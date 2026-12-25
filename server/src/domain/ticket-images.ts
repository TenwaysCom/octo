import { createHash } from "node:crypto";
import type { LarkTicketThreadRef, LarkTicketThreadSnapshot } from "../adapters/postgres/lark-ticket-thread-sync-store.js";
import { readMessageImageKeys } from "./prepared-message-content.js";
import { kcsImageKey } from "./kcs-image-evidence.js";

export function imageDigest(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Keep the exact compact JSON ordering used by Guide's digest_key.
export function imageSource(ref: LarkTicketThreadRef, messageId: string, key: string): string {
  return imageDigest(JSON.stringify([ref.baseId, ref.tableId, ref.recordId, messageId, key]));
}

export function threadImages(snapshot: Pick<LarkTicketThreadSnapshot, "messages" | "preparedMessages">) {
  const messages = new Map<string, typeof snapshot.messages[number]>();
  for (const message of snapshot.messages) {
    if (!message.deleted && !messages.has(message.messageId)) messages.set(message.messageId, message);
  }
  const root = snapshot.messages.find(m => m.rootId)?.rootId
    ?? snapshot.messages.find(m => !m.parentId && !m.rootId)?.messageId;
  return snapshot.preparedMessages.flatMap((message, index) => {
    const raw = messages.get(message.messageId);
    if (!raw) return [];
    return readMessageImageKeys(raw.content, raw.messageType).map((value, i) => ({
      messageId: message.messageId, messageIndex: index + 1, imageIndex: i + 1,
      root: root === message.messageId, createdAt: message.createdAt,
      sender: message.senderLabel || message.senderRole,
      key: kcsImageKey.safeParse(value).data ?? null,
    }));
  });
}

export function ticketImages(snapshot: LarkTicketThreadSnapshot) {
  return threadImages(snapshot).map(({ key, ...item }) => {
    const source = imageSource(snapshot, item.messageId, key ?? "missing:" + item.imageIndex);
    // The client id also binds position, so edited/reordered images cannot silently replace a selection.
    const id = imageDigest(JSON.stringify([source, snapshot.threadId, item.messageIndex, item.imageIndex, item.root]));
    return { ...item, key, source, id };
  });
}

export type TicketImage = ReturnType<typeof ticketImages>[number];
