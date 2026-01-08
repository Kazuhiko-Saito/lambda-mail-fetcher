import Pop3Command from 'node-pop3';
import { simpleParser } from 'mailparser';
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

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
        const list = await pop3.LIST();
        console.log(`処理開始: ${list.length}通`);

        for (const msg of list) {
            const msgNumber = Array.isArray(msg) ? msg[0] : (msg.msgNumber || msg);
            if (!msgNumber) continue;

            const raw = await pop3.RETR(msgNumber);
            const parsed = await simpleParser(raw);

            // 解析関数の呼び出し
            const analysis = analyzeEmail(parsed);

            // DynamoDBへの保存
            await docClient.send(new PutCommand({
                TableName: "MailStorage",
                Item: {
                    messageId: parsed.messageId || `no-id-${Date.now()}-${msgNumber}`,
                    timestamp: parsed.date ? parsed.date.toISOString() : new Date().toISOString(),
                    subject: parsed.subject || "(件名なし)",
                    from: parsed.from?.text || "unknown",
                    body: parsed.text || "",
                    ...analysis // 解析結果（tags, workingHours, isMatching, memo）をマージ
                }
            }));

            console.log(`[${analysis.isMatching ? 'HIT' : 'SKIP'}] ${parsed.subject}`);
        }

        await pop3.QUIT();
        return { statusCode: 200, body: "完了" };

    } catch (err) {
        console.error("Fatal Error:", err);
        throw err;
    }
};