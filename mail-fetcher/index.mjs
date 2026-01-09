import Pop3Command from 'node-pop3';
import { simpleParser } from 'mailparser';
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

/**
 * メールの内容を解析する関数（ロジックの分離）
 */
const analyzeEmail = (parsed) => {
    const subject = parsed.subject || "";
    const body = parsed.text || "";
    const fullText = `${subject}\n${body}`;

    // 1. スキルキーワード判定
    const tags = [];
    if (/Java(?!Script)/i.test(fullText)) tags.push("Java");
    if (/JavaScript|Node\.js/i.test(fullText)) tags.push("JavaScript");
    if (/TypeScript/i.test(fullText)) tags.push("TypeScript");
    if (/Python/i.test(fullText)) tags.push("Python");

    // 2. 稼働時間抽出（140-180h 等）
    const hourMatch = fullText.match(/(\d{3})\s*[-〜~]\s*(\d{3})\s*[hH]/);
    
    // 3. 将来的な拡張用：差出人ごとの特有処理
    const sender = parsed.from?.text || "";
    let memo = "";
    if (sender.includes("specific-vendor.com")) {
        memo = "特定ベンダからの案件です";
    }

    return {
        tags,
        workingHours: hourMatch ? hourMatch[0] : null,
        isMatching: tags.length > 0,
        memo
    };
};

/**
 * Lambdaメインハンドラー
 */
export const handler = async (event) => {
    const pop3 = new Pop3Command({
        host: process.env.POP_HOST,
        user: process.env.POP_USER,
        password: process.env.POP_PASS,
        port: process.env.POP_PORT,
        tls: false
    });

try {
        // UIDLで全メールの固有ID（UID）を取得
        // 戻り値例: [ ['1', 'unique-id-abc'], ['2', 'unique-id-def'], ... ]
        const uidList = (await pop3.UIDL()).reverse();;
        console.log(`サーバー上のメール総数: ${uidList.length}通`);

        // サーバー上の最新順に処理したい場合は reverse() してもOK
        for (const [msgNumber, uid] of uidList) {

            // 1. DynamoDBにこのUIDが既に存在するかチェック
            const existing = await docClient.send(new QueryCommand({
                TableName: "MailStorage",
                KeyConditionExpression: "messageId = :mid",
                ExpressionAttributeValues: {
                    ":mid": uid
                }
            }));

            // 2. 既に存在すれば解析・保存を終了
            if (existing.Items.length > 0) {
                break;
            }

            // 3. 存在しない（新着）場合のみ、本文を取得して解析
            console.log(`新着メール処理中: 番号 ${msgNumber}, UID ${uid}`);
            const raw = await pop3.RETR(msgNumber);
            const parsed = await simpleParser(raw);

            // 解析関数の呼び出し
            const analysis = analyzeEmail(parsed);

            // DynamoDBへの保存（UIDをmessageIdとして使用）
            await docClient.send(new PutCommand({
                TableName: "MailStorage",
                Item: {
                    messageId: uid, // POP3サーバーの不変IDを使用
                    timestamp: parsed.date ? parsed.date.toISOString() : new Date().toISOString(),
                    subject: parsed.subject || "(件名なし)",
                    from: parsed.from?.text || "unknown",
                    body: parsed.text || "",
                    ...analysis
                }
            }));

            console.log(`新規保存成功: ${parsed.subject}`);
        }

        await pop3.QUIT();
        return { statusCode: 200, body: "同期完了" };

    } catch (err) {
        console.error("エラー:", err);
        throw err;
    }
};