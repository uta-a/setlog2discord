import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MediaFetchError } from "../lib/setlog/media";
import type { MessageHead } from "../lib/setlog/realtime";
import { keypair, makeEncryptedClip } from "../lib/setlog/test-helpers";
import { clipNonce, createClipHandler, type ClipDeps } from "./clips";
import type { GroupConfig } from "./config";
import { createIngest } from "./ingest";
import { USER_ACCENT_PALETTE, createMemberDirectory, sniffImage } from "./members";
import { AttachmentTooLargeError, DmBlockedError, displayName, type ClipCardPost } from "./posting";
import { openState } from "./state";

const group: GroupConfig = {
  name: "いつものメンバー",
  conversationId: "conv-1",
  chatConversationId: "conv-1",
};
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const MP4 = Buffer.concat([Buffer.from("\0\0\0\x18ftypmp42"), randomBytes(32)]);

function setup(over: Partial<ClipDeps> = {}, clipOver = {}, fetchFailures = 0) {
  const me = keypair();
  const { clip, bytes } = makeEncryptedClip(me, MP4, clipOver);
  const posts: (ClipCardPost & { nonce: string })[] = [];
  const notes: string[] = [];
  const blocked: number[] = [];
  let fetches = 0;
  const handler = createClipHandler({
    keyring: new Map([["kid-me", me.priv]]),
    myUserId: "u-me",
    fetchMedia: async () => {
      fetches++;
      if (fetches <= fetchFailures) throw new MediaFetchError("HTTP 503");
      return bytes;
    },
    post: async (post, nonce) => {
      if (post.layout !== "clip") throw new Error("クリップはカードの投稿のはず");
      posts.push({ ...post, nonce });
      return "discord-1";
    },
    lookupParent: (id) =>
      id === "parent-current"
        ? { status: "current", discordMessageId: "d-parent", conversationId: "conv-1" }
        : id === "parent-legacy"
          ? { status: "legacy" }
          : { status: "none" },
    profile: async (id) => (id === "u-friend" ? { name: "たろう", avatarPath: "ap/a.heic", color: 0x65ea7b } : undefined),
    notify: async (t) => {
      notes.push(t);
    },
    onDmBlocked: (code) => {
      blocked.push(code);
    },
    retryDelaysMs: [1, 1, 1],
    ...over,
  });
  const run = (msg: object = clip) => handler({ kind: "clip", group, message: msg as unknown as MessageHead });
  return { run, handler, posts, notes, blocked, clip, bytes, fetches: () => fetches };
}

describe("クリップのハンドラ（DM専用）", () => {
  it("音声は mp3 に変換してファイルの部品で投稿する", async () => {
    const MP3 = Buffer.from("ID3-converted");
    const calls: { audio: Buffer; mime: string }[] = [];
    const { handler, posts, clip } = setup({
      toMp3: async (audio, mime) => {
        calls.push({ audio, mime });
        return MP3;
      },
    });
    const audio = { ...clip, type: "snap", contentType: "audio/mp4", media: { ...clip.media, mimeType: "audio/mp4" } };
    await handler({ kind: "audio", group, message: audio as unknown as MessageHead });
    expect(calls).toEqual([{ audio: MP4, mime: "audio/mp4" }]);
    expect(posts[0].video.name).toMatch(/\.mp3$/);
    expect(posts[0].video.data).toEqual(MP3);
    expect(posts[0].asFile).toBe(true);
    expect(posts[0].isVideo).toBe(false);
    expect(posts[0].timestamp).toBe(clip.timestamp);
    expect(posts[0].groupName).toBe("いつものメンバー");
  });

  it("送信者アバターが取得できたときは avatar 添付付きで投稿する", async () => {
    const { run, posts, clip } = setup({
      avatar: async (path) => (path === "ap/a.heic" ? { data: JPEG, ext: "jpg" } : undefined),
    });
    await run();
    expect(posts[0].isVideo).toBe(true);
    expect(posts[0].timestamp).toBe(clip.timestamp);
    expect(posts[0].avatar).toEqual({ name: "avatar.jpg", data: JPEG });
  });

  it("メディア返信の現在 DM 親と切り替え前（legacy）親を両方処理する（H-13）", async () => {
    const cur = setup({}, { parentId: "parent-current" });
    await cur.run();
    expect(cur.posts[0].replyTo).toBe("d-parent");
    expect(cur.posts[0].legacyReply).toBeUndefined();

    const leg = setup({}, { parentId: "parent-legacy" });
    await leg.run();
    expect(leg.posts[0].replyTo).toBeUndefined();
    expect(leg.posts[0].legacyReply).toBe(true);
  });

  it("投稿直前に isActive が false になったら DM 投稿せず undefined を返す（H-05）", async () => {
    let active = true;
    const { run, posts } = setup({
      profile: async () => {
        active = false; // 取得中に休止した状況を模擬
        return { name: "たろう" };
      },
      isActive: () => active,
    });
    expect(await run()).toBeUndefined();
    expect(posts).toEqual([]);
  });

  it("DmBlockedError（50007 / 50278）は記録せず onDmBlocked を呼び、届かない DM へ通知しない", async () => {
    const { run, notes, blocked } = setup({
      post: async () => {
        throw new DmBlockedError(50278);
      },
    });
    expect(await run()).toBeUndefined();
    expect(blocked).toEqual([50278]);
    expect(notes).toEqual([]);
  });

  it("生の例外メッセージに含まれる秘密 URL を DM 通知に漏らさない（H-16）", async () => {
    const { run, notes } = setup({
      post: async () => {
        throw new Error("failed fetching https://secret-cdn.example.com/signed?token=SUPERSECRET");
      },
    });
    await run();
    expect(notes).toHaveLength(1);
    expect(notes[0]).not.toContain("SUPERSECRET");
    expect(notes[0]).not.toContain("secret-cdn.example.com");
  });

  it("削除済み・復号不可・上限超え・一時失敗・WS→補完リカバリを正しく処理する", async () => {
    expect(await setup({}, { isDeleted: true }).run()).toEqual({ result: "skipped" });
    expect(await setup({ keyring: new Map() }).run()).toEqual({ result: "failed" });
    expect(
      await setup({
        post: async () => {
          throw new AttachmentTooLargeError();
        },
      }).run(),
    ).toEqual({ result: "failed" });

    const { handler, clip, posts } = setup({}, {}, 4);
    const store = openState(":memory:");
    const ingest = createIngest({
      store,
      myUserId: "u-me",
      groups: [group],
      handler,
      notify: async () => {},
      fetchMessages: async () => [clip],
      startedAt: 0,
    });
    ingest.onFrame(JSON.stringify({ action: "newMessage", data: clip }));
    await ingest.idle();
    expect(posts.length).toBe(0);
    await ingest.backfill();
    await ingest.idle();
    expect(posts.length).toBe(1);
    expect(posts[0].nonce).toBe(clipNonce("msg-1"));
    expect(store.isProcessed("msg-1")).toBe(true);
    store.close();
  });
});

describe("メンバーのプロフィールと表示名", () => {
  const P = (userId: string, name: string, extra = {}) => ({ userId, name, avatarUrl: null, ...extra });
  const noImage = async () => Buffer.alloc(0);

  it("名前・色を引く", async () => {
    const dir = createMemberDirectory(async () => [P("a", "A", { avatarUrl: "ap/x.heic", tintColor: "#6565EAEA7B7BFFFF" })], noImage);
    expect(await dir.profile("a")).toEqual({ name: "A", avatarPath: "ap/x.heic", color: 0x65ea7b });
    expect(displayName("# 見出し\n[公式](x)")).toBe("# 見出し [公式](x)");
    expect(sniffImage(JPEG)).toBe("jpg");
  });

  it("tintColor 未設定・重複ユーザーにもユーザーごとに異なる固有色を決定的に割り当てる", async () => {
    const makeDir = () =>
      createMemberDirectory(
        async () => [
          P("u-unique", "ユニーク", { tintColor: "#6565EAEA7B7BFFFF" }),
          P("u-dup-1", "重複1", { tintColor: "#1111D5D5F3F3FFFF" }),
          P("u-dup-2", "重複2", { tintColor: "#1111D5D5F3F3FFFF" }),
          P("u-none-1", "無し1", { tintColor: null }),
          P("u-none-2", "無し2", { tintColor: "" }),
        ],
        noImage,
      );

    const d1 = makeDir();
    const d2 = makeDir();
    const ids = ["u-unique", "u-dup-1", "u-dup-2", "u-none-1", "u-none-2"];
    const c1 = await Promise.all(ids.map(async (id) => (await d1.profile(id))?.color));
    const c2 = await Promise.all(ids.map(async (id) => (await d2.profile(id))?.color));

    // 再起動後も同じメンバーなら同じ色になる
    expect(c1).toEqual(c2);
    // ユニークな tintColor はそのまま採用
    expect(c1[0]).toBe(0x65ea7b);
    // 全員に異なる色が割り当てられる
    expect(new Set(c1).size).toBe(ids.length);
    // フォールバック色はパレットから選ばれる
    for (const color of c1.slice(1)) {
      expect(USER_ACCENT_PALETTE).toContain(color);
    }
  });
});
