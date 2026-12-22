import { describe, expect, it } from "vitest";
import type { MessageHead } from "../lib/setlog/realtime";
import { keypair, makeEncryptedText } from "../lib/setlog/test-helpers";
import type { GroupConfig } from "./config";
import { DmBlockedError, type CardPost } from "./posting";
import { LEGACY_REPLY_HEADER, createTextHandler, textBody, textNonce, type TextDeps } from "./texts";

const group: GroupConfig = {
  name: "いつものメンバー",
  conversationId: "conv-clip",
  chatConversationId: "conv-1",
};

function setup(text: string, over: Partial<TextDeps> = {}, msgOver: Record<string, unknown> = {}) {
  const me = keypair();
  const msg = makeEncryptedText(me, text, msgOver);
  const posts: (CardPost & { nonce: string })[] = [];
  const notes: string[] = [];
  const blocked: number[] = [];
  const handler = createTextHandler({
    keyring: new Map([["kid-me", me.priv]]),
    myUserId: "u-me",
    post: async (post, nonce) => {
      if (post.layout === "clip") throw new Error("テキストは embed の投稿のはず");
      posts.push({ ...post, nonce });
      return "discord-t";
    },
    lookupParent: (id, convId) =>
      id === "chat-parent" && convId === "conv-1"
        ? { status: "current", discordMessageId: "discord-chat", conversationId: "conv-1" }
        : id === "old-server-msg" && convId === "conv-1"
          ? { status: "legacy" }
          : { status: "none" },
    profile: async () => ({ name: "たろう", avatarPath: "ap/t.heic", color: 0x123456 }),
    notify: async (t) => {
      notes.push(t);
    },
    onDmBlocked: (code) => {
      blocked.push(code);
    },
    ...over,
  });
  const run = (m: object = msg) => handler({ kind: "text", group, message: m as unknown as MessageHead });
  return { run, handler, posts, notes, blocked, msg };
}

describe("テキストのハンドラ（DM専用）", () => {
  it("送信者アバターが取得できたときは avatar 添付付きで転送する", async () => {
    const img = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const t = setup("アイコン付き", {
      avatar: async (path) => (path === "ap/t.heic" ? { data: img, ext: "png" } : undefined),
    });
    await t.run();
    expect(t.posts[0].avatar).toEqual({ name: "avatar.png", data: img });
  });

  it("復号して DM へ embed で転送し、現在 DM 返信・切り替え前返信・別会話親の非リンクを正しく扱う（H-12）", async () => {
    const a = setup("いいね", {}, { parentId: "chat-parent" });
    await a.run();
    expect(a.posts[0].replyTo).toBe("discord-chat");
    expect(a.posts[0].nonce).toBe(textNonce("txt-1"));

    const legacy = setup("覚えてる？", {}, { parentId: "old-server-msg" });
    await legacy.run();
    expect(legacy.posts[0].replyTo).toBeUndefined();
    expect(legacy.posts[0].description).toBe(`${LEGACY_REPLY_HEADER}\n覚えてる？`);

    // クリップ会話の親 ID をチャット側から参照してもリンクされない
    const cross = setup("別会話", {}, { parentId: "clip-from-other-conv" });
    await cross.run();
    expect(cross.posts[0].replyTo).toBeUndefined();
    expect(cross.posts[0].description).toBe("別会話");
  });

  it("投稿直前に isActive が false になったら投稿せず undefined を返す（H-05）", async () => {
    let active = true;
    const { run, posts } = setup("テスト", {
      profile: async () => {
        active = false;
        return { name: "たろう" };
      },
      isActive: () => active,
    });
    expect(await run()).toBeUndefined();
    expect(posts).toEqual([]);
  });

  it("DmBlockedError（50007 / 50278）は記録せず onDmBlocked を呼び通知しない", async () => {
    const { run, notes, blocked } = setup("ひみつ", {
      post: async () => {
        throw new DmBlockedError(50007);
      },
    });
    expect(await run()).toBeUndefined();
    expect(blocked).toEqual([50007]);
    expect(notes).toEqual([]);
  });
});

describe("textBody（L-02 UTF-16 安全切り詰め）", () => {
  it("サロゲートペア絵文字が大量でも UTF-16 4096 単位以内に収め、サロゲートペアを壊さない", () => {
    const out = textBody("😀".repeat(3000));
    expect(out.length).toBeLessThanOrEqual(4096);
    // 末尾が孤立した上位サロゲートでないこと
    const last = out.charCodeAt(out.length - 1);
    expect(last < 0xd800 || last > 0xdbff).toBe(true);
    expect(textBody("*強調* # 見出し")).toBe("\\*強調\\* # 見出し");
    expect(textBody("  ")).toBe("（空のメッセージ）");
  });
});
