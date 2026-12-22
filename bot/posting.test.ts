import { describe, expect, it } from "vitest";
import { captionText, resolveAuthor } from "./posting";

describe("captionText", () => {
  it("空でないキャプションを行ごとにつなぐ（setlog のキャプションは平文）", () => {
    const media = {
      captions: [
        { style: 0, text: " 海 ", time: "", translation: "{0, 0}" },
        { style: 0, text: "", time: "", translation: "{0, 0}" },
        { style: 0, text: "最高", time: "", translation: "{0, 0}" },
      ],
    };
    expect(captionText(media)).toBe("海\n最高");
  });

  it("キャプションが無い・空・形が違うときは undefined（クリップの投稿は止めない）", () => {
    expect(captionText({})).toBeUndefined();
    expect(captionText({ captions: [{ text: "  " }] })).toBeUndefined();
    expect(captionText({ captions: "x" })).toBeUndefined();
    expect(captionText({ captions: [{ text: 1 }, null] })).toBeUndefined();
    expect(captionText(undefined)).toBeUndefined();
  });

  it("制御文字を除き、行の中の改行は空白にし、長すぎれば切る", () => {
    expect(captionText({ captions: [{ text: "a\u0000b‮c\nd" }] })).toBe("a b c d");
    expect([...(captionText({ captions: [{ text: "あ".repeat(500) }] }) ?? "")].length).toBe(200);
  });
});

describe("resolveAuthor", () => {
  it("プロフィールとアバター画像を解決し、取得失敗・タイムアウト時はアバター無しで返す", async () => {
    const img = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const ok = await resolveAuthor(
      {
        profile: async () => ({ name: "はる", avatarPath: "ap/haru.heic", color: 0x65ea7b }),
        avatar: async (path) => (path === "ap/haru.heic" ? { data: img, ext: "jpg" } : undefined),
      },
      "u-1",
      undefined,
      100,
    );
    expect(ok).toEqual({ name: "はる", color: 0x65ea7b, avatar: { name: "avatar.jpg", data: img } });

    const timedOut = await resolveAuthor(
      {
        profile: async () => ({ name: "はる", avatarPath: "ap/slow.heic", color: 0x65ea7b }),
        avatar: () => new Promise(() => {}),
      },
      "u-1",
      undefined,
      10,
    );
    expect(timedOut).toEqual({ name: "はる", color: 0x65ea7b });
  });
});
