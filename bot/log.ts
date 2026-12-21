/**
 * 最小限のロガーと安全なエラー要約（設計 §4.3・§5・§6）。
 * トークン・パスフレーズ・署名付き URL・メッセージ本文をログや DM 通知に残さない。
 */
const stamp = () => new Date().toISOString();

const SAFE_ERROR_NAME = /^[A-Za-z0-9_]{1,40}$/;

/**
 * 例外を許可リスト方式の安全な短いエラー種別へ変換する。
 * 外部ライブラリの生の message や任意の name はそのまま出さない。
 */
export function safeErrorSummary(e: unknown): string {
  if (!e || typeof e !== "object") return "unknown_error";
  const obj = e as { name?: unknown; code?: unknown; status?: unknown; endpoint?: unknown };
  const name = typeof obj.name === "string" && SAFE_ERROR_NAME.test(obj.name) ? obj.name : "Error";
  const parts: string[] = [name];
  if (typeof obj.status === "number" && Number.isFinite(obj.status)) {
    parts.push(`HTTP ${obj.status}`);
  }
  if (typeof obj.code === "number" || (typeof obj.code === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(obj.code))) {
    parts.push(`code=${obj.code}`);
  }
  if (typeof obj.endpoint === "string" && /^\/[A-Za-z0-9_./-]{1,80}$/.test(obj.endpoint)) {
    parts.push(obj.endpoint);
  }
  return parts.join(" ");
}

/** ログ出力から URL・制御文字を取り除く。 */
export function sanitizeLogLine(msg: string): string {
  return msg
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ");
}

export const log = {
  info: (msg: string) => console.log(`${stamp()} INFO  ${sanitizeLogLine(msg)}`),
  warn: (msg: string) => console.warn(`${stamp()} WARN  ${sanitizeLogLine(msg)}`),
  error: (msg: string) => console.error(`${stamp()} ERROR ${sanitizeLogLine(msg)}`),
};
