import type {
  BackendStatus, MediaData, SentMessage, SimpleChat, SimpleContact, SimpleMessage, WhatsAppBackend,
} from './backend.js';

/**
 * WHATSAPP_ALLOWED_CHATS: the only chats this server may touch.
 *
 * A linked device sees the whole account. With this setting the agent sees and reaches only
 * the listed chats: everything else is refused before the backend is asked, and leaves out of
 * lists. Webhook events follow the same list (see MessageEventHost.allowsChats).
 *
 * The check is closed by default. An ID only matches when it is one of the listed chats, or a
 * known other name for one of them (a phone number and its private @lid id). An ID the server
 * cannot tie to a listed chat is refused, never let through.
 */
export const ALLOWED_CHATS_ENV = 'WHATSAPP_ALLOWED_CHATS';

const KNOWN_SERVERS = new Set(['s.whatsapp.net', 'c.us', 'g.us', 'lid']);

/** One form per chat: lower case, no device part, and @c.us treated as @s.whatsapp.net. */
export function chatKey(id: string): string {
  const value = id.trim().toLowerCase();
  const at = value.lastIndexOf('@');
  if (at < 0) return value;
  let user = value.slice(0, at);
  let server = value.slice(at + 1);
  if (server === 'c.us') server = 's.whatsapp.net';
  if (server === 's.whatsapp.net' || server === 'lid') user = user.split(':')[0]!.split('_')[0]!;
  return `${user}@${server}`;
}

/** A phone number (any usual spelling with country code) or a chat ID, as a chat ID. */
export function parseChatEntry(entry: string): string {
  const value = entry.trim();
  if (value.includes('@')) {
    const key = chatKey(value);
    const [user, server] = key.split('@') as [string, string];
    if (!user || /\s/.test(user) || !KNOWN_SERVERS.has(server)) {
      throw new Error(`${ALLOWED_CHATS_ENV}: '${value}' is not a chat ID. Use a phone number with country code, `
        + 'or an ID ending in @c.us, @s.whatsapp.net, @g.us or @lid.');
    }
    return key;
  }
  const compact = value.replace(/[\s\-()./]/g, '');
  let digits: string;
  if (compact.startsWith('+')) digits = compact.slice(1);
  else if (compact.startsWith('00')) digits = compact.slice(2);
  else if (compact.startsWith('0')) {
    throw new Error(`${ALLOWED_CHATS_ENV}: '${value}' looks like a number without country code. `
      + 'Write it with the country code, for example +49 151 12345678 or 4915112345678.');
  } else digits = compact;
  if (!/^\d{7,15}$/.test(digits)) {
    throw new Error(`${ALLOWED_CHATS_ENV}: '${value}' is not a phone number. Use the international form, `
      + 'for example +49 151 12345678 or 4915112345678.');
  }
  return `${digits}@s.whatsapp.net`;
}

export class ChatLimit {
  /** The listed chats as chat IDs, phone numbers as `<digits>@s.whatsapp.net`. */
  readonly chats: readonly string[];

  constructor(entries: string[]) {
    if (!entries.length) throw new Error(`${ALLOWED_CHATS_ENV} must list at least one chat.`);
    this.chats = [...new Set(entries.map(parseChatEntry))];
  }

  /** Keys of every ID that counts as a listed chat, given the other names the backend knows. */
  keys(aliases: Iterable<string> = []): Set<string> {
    const keys = new Set(this.chats.map(chatKey));
    for (const alias of aliases) keys.add(chatKey(alias));
    return keys;
  }
}

/**
 * The limit set for this process, or null for none. A value that is present but lists nothing,
 * or holds a mistake, stops the server: a typo must never quietly open the whole account.
 */
export function chatLimitFromEnv(value: string | undefined = process.env[ALLOWED_CHATS_ENV]): ChatLimit | null {
  if (value === undefined) return null;
  const entries = value.split(/[,;\n]/).map(entry => entry.trim()).filter(Boolean);
  if (!entries.length) {
    throw new Error(`${ALLOWED_CHATS_ENV} is set but lists no chat. Remove it to allow every chat, or list at least one.`);
  }
  return new ChatLimit(entries);
}

export function outsideLimitError(id: string): Error {
  return new Error(`This server may only use the chats listed in ${ALLOWED_CHATS_ENV}; ${id} is not one of them.`);
}

/** List windows wide enough to find the allowed chats among the most recent ones. */
const LIST_WINDOW = 1000;

/**
 * The backend as the tools see it when a chat limit is set. Optional abilities the backend
 * gains later stay hidden here until this class handles them, so a new feature cannot open
 * the account by accident.
 */
export class ChatLimitedBackend implements WhatsAppBackend {
  onMessage?: WhatsAppBackend['onMessage'];
  messageEvents?: WhatsAppBackend['messageEvents'];
  getSelfIds?: WhatsAppBackend['getSelfIds'];
  getVoiceTranscript?: WhatsAppBackend['getVoiceTranscript'];
  saveVoiceTranscript?: WhatsAppBackend['saveVoiceTranscript'];
  sendReaction?: WhatsAppBackend['sendReaction'];
  rejectCall?: WhatsAppBackend['rejectCall'];

  constructor(private readonly inner: WhatsAppBackend, readonly limit: ChatLimit) {
    const { onMessage, messageEvents, getSelfIds, getVoiceTranscript, saveVoiceTranscript, sendReaction, rejectCall } = inner;
    if (onMessage) {
      this.onMessage = listener => onMessage.call(inner, message => {
        void this.isAllowed(this.chatOf(message)).then(allowed => { if (allowed) listener(message); }, () => {});
      });
    }
    // Events filter themselves with the same list (see MessageEventHost.allowsChats).
    if (messageEvents) this.messageEvents = () => messageEvents.call(inner);
    if (getSelfIds) this.getSelfIds = () => getSelfIds.call(inner);
    // Only reached for messages that passed assertMessageAllowed or came from an allowed chat.
    if (getVoiceTranscript) this.getVoiceTranscript = id => getVoiceTranscript.call(inner, id);
    if (saveVoiceTranscript) this.saveVoiceTranscript = (id, text) => saveVoiceTranscript.call(inner, id, text);
    if (sendReaction) {
      this.sendReaction = async (id, emoji) => {
        if (!(await this.allowedMessage(id))) throw new Error(`Message not found: ${id}`);
        return sendReaction.call(inner, id, emoji);
      };
    }
    // Call IDs only reach the agent through call events, which are limited to the list.
    if (rejectCall) this.rejectCall = id => rejectCall.call(inner, id);
  }

  get backend(): WhatsAppBackend['backend'] { return this.inner.backend; }
  get sessionDir(): string | undefined { return this.inner.sessionDir; }

  /** Keys of the listed chats and every other name the backend knows for them. */
  private async allowedKeys(): Promise<Set<string>> {
    let aliases: string[] = [];
    try { aliases = await this.inner.chatAliases?.([...this.limit.chats]) ?? []; } catch { /* listed IDs still count */ }
    return this.limit.keys(aliases);
  }

  private async isAllowed(id: string | undefined): Promise<boolean> {
    return !!id && (await this.allowedKeys()).has(chatKey(id));
  }

  private async assertChat(id: string): Promise<void> {
    if (!(await this.isAllowed(id))) throw outsideLimitError(id);
  }

  private chatOf(message: SimpleMessage): string | undefined {
    return message.chatId ?? (message.fromMe ? message.to : message.from);
  }

  /** The message, if it exists and sits in an allowed chat; throws for one outside the list. */
  private async allowedMessage(id: string): Promise<SimpleMessage | null> {
    const message = await this.inner.getMessageById(id);
    if (!message) return null;
    const chat = this.chatOf(message);
    if (!(await this.isAllowed(chat))) throw outsideLimitError(chat ?? 'this chat');
    return message;
  }

  async assertMessageAllowed(id: string): Promise<void> {
    await this.allowedMessage(id);
  }

  initialize(): Promise<void> { return this.inner.initialize(); }
  destroy(): Promise<void> { return this.inner.destroy(); }
  logout(): Promise<void> { return this.inner.logout(); }
  isAuthenticated(): boolean { return this.inner.isAuthenticated(); }
  getLatestQrCode(): string | null { return this.inner.getLatestQrCode(); }
  getLatestPairingCode(): string | null { return this.inner.getLatestPairingCode(); }
  requestPairingCode(phoneNumber: string): Promise<string> { return this.inner.requestPairingCode(phoneNumber); }
  waitForAuthOutcome(timeoutMs?: number): Promise<void> { return this.inner.waitForAuthOutcome(timeoutMs); }
  ensureReady(timeoutMs?: number): Promise<void> { return this.inner.ensureReady(timeoutMs); }
  onSessionInvalidated(listener: () => void): void { this.inner.onSessionInvalidated(listener); }

  getStatus(): BackendStatus {
    return { ...this.inner.getStatus(), allowedChats: [...this.limit.chats] };
  }

  chatAliases(ids: string[]): Promise<string[]> {
    return this.inner.chatAliases?.(ids) ?? Promise.resolve(ids);
  }

  async searchContacts(query: string): Promise<SimpleContact[]> {
    const contacts = await this.inner.searchContacts(query);
    const keys = await this.allowedKeys();
    return contacts.filter(contact => keys.has(chatKey(contact.id)));
  }

  async getContactById(id: string): Promise<SimpleContact | null> {
    await this.assertChat(id);
    return this.inner.getContactById(id);
  }

  async listChats(limit = 20, includeLastMessage = true): Promise<SimpleChat[]> {
    const chats = await this.inner.listChats(LIST_WINDOW, includeLastMessage);
    const keys = await this.allowedKeys();
    return chats.filter(chat => keys.has(chatKey(chat.id))).slice(0, limit);
  }

  async getChatById(id: string): Promise<SimpleChat | null> {
    await this.assertChat(id);
    return this.inner.getChatById(id);
  }

  async getMessages(chatId: string, limit?: number): Promise<SimpleMessage[]> {
    await this.assertChat(chatId);
    return this.inner.getMessages(chatId, limit);
  }

  getMessageById(id: string): Promise<SimpleMessage | null> {
    return this.allowedMessage(id);
  }

  async sendMessage(to: string, content: string): Promise<SentMessage> {
    await this.assertChat(to);
    return this.inner.sendMessage(to, content);
  }

  async sendMedia(to: string, mediaPathOrUrl: string, caption?: string): Promise<SentMessage> {
    await this.assertChat(to);
    return this.inner.sendMedia(to, mediaPathOrUrl, caption);
  }

  async sendMediaFromBase64(to: string, data: string, mimeType: string, filename?: string, caption?: string): Promise<SentMessage> {
    await this.assertChat(to);
    return this.inner.sendMediaFromBase64(to, data, mimeType, filename, caption);
  }

  async sendVoiceNote(to: string, audioPath: string): Promise<SentMessage> {
    await this.assertChat(to);
    return this.inner.sendVoiceNote(to, audioPath);
  }

  async downloadMedia(id: string): Promise<MediaData | null> {
    if (!(await this.allowedMessage(id))) return null;
    return this.inner.downloadMedia(id);
  }
}

/** The backend the tools should use: limited when WHATSAPP_ALLOWED_CHATS is set. */
export function limitBackend(backend: WhatsAppBackend, limit: ChatLimit | null): WhatsAppBackend {
  return limit && !(backend instanceof ChatLimitedBackend) ? new ChatLimitedBackend(backend, limit) : backend;
}
