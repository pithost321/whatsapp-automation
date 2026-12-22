import { EventEmitter } from 'events';
import { Client, LocalAuth, MessageMedia, Location } from 'whatsapp-web.js';
import * as qrcode from 'qrcode';
import * as path from 'path';
import {
  IWhatsAppEngine,
  EngineStatus,
  EngineEventCallbacks,
  MessageResult,
  MediaInput,
  IncomingMessage,
  Contact,
  Group,
  GroupInfo,
  GroupParticipant,
  LocationInput,
  ContactCard,
  MessageReaction,
  Label,
  Channel,
  ChannelMessage,
  Status,
  TextStatusOptions,
  StatusResult,
  Catalog,
  Product,
  ProductQueryOptions,
  PaginatedProducts,
} from '../interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';
import {
  GroupChat,
  MessageWithReactions,
  BusinessClient,
  WwjsChannelData,
  GroupCreateResult,
} from '../types/whatsapp-web-js.types';

export interface WhatsAppWebJsConfig {
  sessionId: string;
  sessionDataPath: string;
  puppeteer?: {
    headless?: boolean;
    args?: string[];
  };
  // Phase 3: Proxy per session
  proxy?: {
    url: string;
    type: 'http' | 'https' | 'socks4' | 'socks5';
  };
}

export class WhatsAppWebJsAdapter extends EventEmitter implements IWhatsAppEngine {
  private client: Client | null = null;
  private status: EngineStatus = EngineStatus.DISCONNECTED;
  private qrCode: string | null = null;
  private phoneNumber: string | null = null;
  private pushName: string | null = null;
  private callbacks: EngineEventCallbacks = {};
  private pagePatched = false;

  constructor(private readonly config: WhatsAppWebJsConfig) {
    super();
  }

  private readonly logger = createLogger('WhatsAppWebJsAdapter');

  async initialize(callbacks: EngineEventCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.setStatus(EngineStatus.INITIALIZING);

    try {
      // Build puppeteer args, including proxy if configured
      const puppeteerArgs = this.config.puppeteer?.args || [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu',
      ];

      // Add proxy configuration if provided
      if (this.config.proxy) {
        puppeteerArgs.push(`--proxy-server=${this.config.proxy.url}`);
        this.logger.log(
          `Using proxy: ${this.config.proxy.type}://${this.config.proxy.url.replace(/:[^:@]*@/, ':***@')}`,
        );
      }

      this.client = new Client({
        authStrategy: new LocalAuth({
          clientId: this.config.sessionId,
          dataPath: path.resolve(this.config.sessionDataPath),
        }),
        puppeteer: {
          headless: this.config.puppeteer?.headless ?? true,
          args: puppeteerArgs,
        },
      });

      this.setupEventHandlers();
      await this.client.initialize();
    } catch (error) {
      this.setStatus(EngineStatus.FAILED);
      throw error;
    }
  }

  private setupEventHandlers(): void {
    if (!this.client) return;

    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    this.client.on('qr', async (qr: string) => {
      try {
        this.qrCode = await qrcode.toDataURL(qr);
        this.setStatus(EngineStatus.QR_READY);
        this.callbacks.onQRCode?.(this.qrCode);
      } catch (error) {
        this.logger.error('Error generating QR code', String(error));
      }
    });

    this.client.on('authenticated', () => {
      this.setStatus(EngineStatus.AUTHENTICATING);
      this.qrCode = null;
      this.pagePatched = false;
    });

    this.client.on('ready', () => {
      try {
        const info = this.client?.info;
        this.phoneNumber = info?.wid?.user || null;
        this.pushName = info?.pushname || null;
        this.setStatus(EngineStatus.READY);
        void this.installPagePatches();
        this.callbacks.onReady?.(this.phoneNumber || '', this.pushName || '');
      } catch (error) {
        this.logger.error('Error getting client info', String(error));
        this.setStatus(EngineStatus.READY);
        this.callbacks.onReady?.('', '');
      }
    });

    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    this.client.on('message', async msg => {
      try {
        const incomingMessage: IncomingMessage = {
          id: msg.id._serialized,
          from: msg.from,
          to: msg.to,
          chatId: msg.from,
          body: msg.body,
          type: msg.type,
          timestamp: msg.timestamp,
          fromMe: msg.fromMe,
          isGroup: msg.from.endsWith('@g.us'),
        };

        // Handle media
        if (msg.hasMedia) {
          try {
            const media = await msg.downloadMedia();
            if (media) {
              incomingMessage.media = {
                mimetype: media.mimetype,
                filename: media.filename || undefined,
                data: media.data,
              };
            }
          } catch (error) {
            this.logger.error('Error downloading media', String(error));
          }
        }

        // Handle quoted message
        if (msg.hasQuotedMsg) {
          try {
            const quoted = await msg.getQuotedMessage();
            incomingMessage.quotedMessage = {
              id: quoted.id._serialized,
              body: quoted.body,
            };
          } catch (error) {
            this.logger.error('Error getting quoted message', String(error));
          }
        }

        this.callbacks.onMessage?.(incomingMessage);
      } catch (error) {
        this.logger.error('Error processing incoming message', String(error));
      }
    });

    this.client.on('message_ack', (msg, ack) => {
      this.callbacks.onMessageAck?.(msg.id._serialized, ack);
    });

    this.client.on('disconnected', reason => {
      this.setStatus(EngineStatus.DISCONNECTED);
      this.pagePatched = false;
      this.callbacks.onDisconnected?.(reason);
    });

    this.client.on('auth_failure', () => {
      this.setStatus(EngineStatus.FAILED);
      this.callbacks.onDisconnected?.('Authentication failed');
    });
  }

  private setStatus(status: EngineStatus): void {
    this.status = status;
    this.callbacks.onStateChanged?.(status);
    this.emit('stateChanged', status);
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      try {
        // Use destroy instead of logout to preserve session data
        // This allows reconnecting without needing to scan QR again
        await this.client.destroy();
      } catch (error) {
        this.logger.warn('Destroy client failed:', String(error));
        // Already destroyed or not initialized - ignore
      }
      this.client = null;
      this.setStatus(EngineStatus.DISCONNECTED);
    }
  }

  async logout(): Promise<void> {
    if (this.client) {
      try {
        // Logout clears session data - user will need to scan QR again
        await this.client.logout();
      } catch (error) {
        this.logger.warn('Logout failed:', String(error));
        // Fall back to destroy if logout fails
        try {
          await this.client.destroy();
        } catch (destroyError) {
          this.logger.warn('Client destroy also failed during logout fallback', String(destroyError));
        }
      }
      this.client = null;
      this.setStatus(EngineStatus.DISCONNECTED);
    }
  }

  async destroy(): Promise<void> {
    if (this.client) {
      await this.client.destroy();
      this.client = null;
      this.setStatus(EngineStatus.DISCONNECTED);
    }
  }

  getStatus(): EngineStatus {
    return this.status;
  }

  getQRCode(): string | null {
    return this.qrCode;
  }

  getPhoneNumber(): string | null {
    return this.phoneNumber;
  }

  getPushName(): string | null {
    return this.pushName;
  }

  async sendTextMessage(chatId: string, text: string): Promise<MessageResult> {
    return this.withRetry(async ({ waitReady }) => {
      await waitReady();
      const pending = this.waitForMessageCreated(chatId, { text });
      const msg = await this.client!.sendMessage(chatId, text);
      if (this.extractSerializedId(msg?.id)) {
        pending.catch(() => {});
        return this.toMessageResult(msg ?? {});
      }
      return pending;
    });
  }

  async sendImageMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMediaMessage(chatId, media);
  }

  async sendVideoMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMediaMessage(chatId, media);
  }

  async sendAudioMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMediaMessage(chatId, media);
  }

  async sendDocumentMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMediaMessage(chatId, media);
  }

  private async sendMediaMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.withRetry(async ({ waitReady }) => {
      await waitReady();

      let messageMedia: MessageMedia;

      if (typeof media.data === 'string') {
        if (media.data.startsWith('http://') || media.data.startsWith('https://')) {
          // URL
          messageMedia = await MessageMedia.fromUrl(media.data);
        } else {
          // Base64
          messageMedia = new MessageMedia(media.mimetype, media.data, media.filename);
        }
      } else {
        // Buffer
        messageMedia = new MessageMedia(media.mimetype, media.data.toString('base64'), media.filename);
      }

      const pending = this.waitForMessageCreated(chatId, { text: media.caption });
      const msg = await this.client!.sendMessage(chatId, messageMedia, {
        caption: media.caption,
      });

      if (this.extractSerializedId(msg?.id)) {
        pending.catch(() => {});
        return this.toMessageResult(msg ?? {});
      }
      return pending;
    });
  }

  async getContacts(): Promise<Contact[]> {
    await this.ensureReady(30000);
    const contacts = await this.client!.getContacts();

    return contacts.map(c => ({
      id: c.id._serialized,
      name: c.name || undefined,
      pushName: c.pushname || undefined,
      number: c.number,
      isMyContact: c.isMyContact,
      isBlocked: c.isBlocked,
    }));
  }

  async getContactById(contactId: string): Promise<Contact | null> {
    await this.ensureReady(30000);
    try {
      const contact = await this.client!.getContactById(contactId);
      return {
        id: contact.id._serialized,
        name: contact.name || undefined,
        pushName: contact.pushname || undefined,
        number: contact.number,
        isMyContact: contact.isMyContact,
        isBlocked: contact.isBlocked,
      };
    } catch (error) {
      this.logger.warn(`Failed to get contact: ${contactId}`, String(error));
      return null;
    }
  }

  async checkNumberExists(number: string): Promise<boolean> {
    await this.ensureReady(30000);
    const numberId = await this.client!.getNumberId(number);
    return numberId !== null;
  }

  async getGroups(): Promise<Group[]> {
    await this.ensureReady(30000);
    const selfWid = this.client?.info?.wid?._serialized;

    // `client.getChats()` serializes every chat and can throw a minified error
    // from WhatsApp Web on some non-group chats. Serialize group chats only,
    // isolating each one so a single bad chat cannot fail the whole request.
    return this.client!.pupPage!.evaluate(async (self: string | undefined): Promise<Group[]> => {
      const w = window as unknown as {
        require: (m: string) => { Chat?: { getModelsArray: () => unknown[] } };
        WWebJS: { getChatModel: (c: unknown) => Promise<Record<string, unknown>> };
      };
      const chats = w.require('WAWebCollections').Chat?.getModelsArray() ?? [];
      const result: Group[] = [];

      for (const chat of chats) {
        if (!(chat as { isGroup?: boolean }).isGroup) continue;
        try {
          const model = await w.WWebJS.getChatModel(chat);
          if (!model || !model.isGroup || typeof model.id !== 'string') continue;
          const participants = Array.isArray(model.participants)
            ? (model.participants as Array<{ id?: string; isAdmin?: boolean }>)
            : [];
          result.push({
            id: model.id,
            name: (model.name as string) || (model.formattedTitle as string) || '',
            participantsCount: participants.length || undefined,
            isAdmin: participants.some(p => p.isAdmin && p.id === self),
          });
        } catch {
          // Chat serialization unsupported by this WhatsApp Web build; skip it
        }
      }

      return result;
    }, selfWid);
  }

  // ============= Phase 3: Extended Messaging =============

  async sendLocationMessage(chatId: string, location: LocationInput): Promise<MessageResult> {
    return this.withRetry(async ({ waitReady }) => {
      await waitReady();
      const loc = new Location(location.latitude, location.longitude, {
        name: location.description || '',
        address: location.address || '',
      });
      const pending = this.waitForMessageCreated(chatId);
      const msg = await this.client!.sendMessage(chatId, loc);
      if (this.extractSerializedId(msg?.id)) {
        pending.catch(() => {});
        return this.toMessageResult(msg ?? {});
      }
      return pending;
    });
  }

  async sendContactMessage(chatId: string, contact: ContactCard): Promise<MessageResult> {
    return this.withRetry(async ({ waitReady }) => {
      await waitReady();
      const vcard = [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${contact.name}`,
        `TEL;type=CELL;type=VOICE;waid=${contact.number}:+${contact.number}`,
        'END:VCARD',
      ].join('\n');

      const pending = this.waitForMessageCreated(chatId);
      const msg = await this.client!.sendMessage(chatId, vcard, {
        parseVCards: true,
      });
      if (this.extractSerializedId(msg?.id)) {
        pending.catch(() => {});
        return this.toMessageResult(msg ?? {});
      }
      return pending;
    });
  }

  async sendStickerMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.withRetry(async ({ waitReady }) => {
      await waitReady();
      let messageMedia: MessageMedia;

      if (typeof media.data === 'string') {
        if (media.data.startsWith('http://') || media.data.startsWith('https://')) {
          messageMedia = await MessageMedia.fromUrl(media.data);
        } else {
          messageMedia = new MessageMedia(media.mimetype, media.data, media.filename);
        }
      } else {
        messageMedia = new MessageMedia(media.mimetype, media.data.toString('base64'), media.filename);
      }

      const pending = this.waitForMessageCreated(chatId);
      const msg = await this.client!.sendMessage(chatId, messageMedia, {
        sendMediaAsSticker: true,
      });

      if (this.extractSerializedId(msg?.id)) {
        pending.catch(() => {});
        return this.toMessageResult(msg ?? {});
      }
      return pending;
    });
  }

  async replyToMessage(chatId: string, quotedMsgId: string, text: string): Promise<MessageResult> {
    return this.withRetry(async ({ waitReady }) => {
      await waitReady();
      const quotedMsg = await this.client!.getMessageById(quotedMsgId);

      if (!quotedMsg) {
        throw new Error(`Message ${quotedMsgId} not found`);
      }

      const pending = this.waitForMessageCreated(chatId, { text });
      const msg = await quotedMsg.reply(text);
      if (this.extractSerializedId(msg?.id)) {
        pending.catch(() => {});
        return this.toMessageResult(msg ?? {});
      }
      return pending;
    });
  }

  async forwardMessage(fromChatId: string, toChatId: string, messageId: string): Promise<MessageResult> {
    return this.withRetry(async ({ waitReady }) => {
      await waitReady();
      const msgToForward = await this.client!.getMessageById(messageId);

      if (!msgToForward) {
        throw new Error(`Message ${messageId} not found`);
      }

      await this.ensureLazyModule('WAWebChatForwardMessage');

      await this.client!.pupPage!.evaluate(
        async (msgId: string, targetChatId: string, sourceChatId: string) => {
          interface PageMsg {
            id: { fromMe: boolean };
          }
          interface PageWindow {
            require: (m: string) => unknown;
            WWebJS: {
              getChat: (id: string, opts: { getAsModel: boolean }) => Promise<Record<string, unknown> | null>;
            };
          }
          const w = window as unknown as PageWindow;
          try {
            const Collections = w.require('WAWebCollections') as {
              Msg: {
                get: (id: string) => PageMsg | undefined;
                getMessagesById: (ids: string[]) => Promise<{ messages?: PageMsg[] } | undefined>;
              };
            };
            const rawMsg =
              Collections.Msg.get(msgId) ?? (await Collections.Msg.getMessagesById([msgId]))?.messages?.[0];
            if (!rawMsg) throw new Error('source message not found');
            const chat = await w.WWebJS.getChat(targetChatId, { getAsModel: false });
            if (!chat) throw new Error('target chat not found');
            const forwardMod = w.require('WAWebChatForwardMessage') as {
              forwardMessages: (args: unknown) => Promise<unknown>;
            };
            if (!forwardMod || typeof forwardMod.forwardMessages !== 'function') {
              throw new Error('WAWebChatForwardMessage module unavailable (bootloader did not register it)');
            }
            return await forwardMod.forwardMessages({
              chat,
              msgs: [rawMsg],
              multicast: true,
              includeCaption: true,
              appendedText: undefined,
            });
          } catch (e) {
            const err = e as Error;
            const stack = err?.stack || err?.message || 'unknown error';
            throw new Error(`forward failed [from=${sourceChatId}]: ${stack}`, { cause: e });
          }
        },
        messageId,
        toChatId,
        fromChatId,
      );

      return {
        id: `fwd_${messageId}`,
        timestamp: Date.now(),
      };
    });
  }

  // ============= Phase 3: Group Management =============

  async getGroupInfo(groupId: string): Promise<GroupInfo | null> {
    await this.ensureReady(30000);
    try {
      const chat = await this.client!.getChatById(groupId);
      if (!chat.isGroup) {
        return null;
      }
      const groupChat = chat as unknown as GroupChat;
      const participants: GroupParticipant[] = (groupChat.participants || []).map(p => ({
        id: String(p.id._serialized),
        number: String(p.id.user),
        name: p.name ? String(p.name) : undefined,
        isAdmin: Boolean(p.isAdmin),
        isSuperAdmin: Boolean(p.isSuperAdmin),
      }));

      return {
        id: chat.id._serialized,
        name: chat.name,
        description: groupChat.description ? String(groupChat.description) : undefined,
        owner: groupChat.owner?._serialized ? String(groupChat.owner._serialized) : undefined,
        createdAt: groupChat.createdAt,
        participants,
        isReadOnly: Boolean(groupChat.isReadOnly),
        isAnnounce: Boolean(groupChat.isAnnounce),
      };
    } catch (error) {
      this.logger.warn(`Failed to get group: ${groupId}`, String(error));
      return null;
    }
  }

  async createGroup(name: string, participants: string[]): Promise<Group> {
    await this.ensureReady(30000);
    // WAWebGroupCreateJob ships in a lazy bundle; register it first.
    await this.ensureLazyModule('WAWebGroupCreateJob');
    // Ensure participant IDs are in correct format
    const participantIds = participants.map(p => (p.includes('@') ? p : `${p}@c.us`));
    const result = await this.client!.createGroup(name, participantIds);

    const groupId = String((result as unknown as GroupCreateResult).gid._serialized);
    return {
      id: groupId,
      name: name,
      participantsCount: participants.length,
    };
  }

  async addParticipants(groupId: string, participants: string[]): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error('Chat is not a group');
    }
    const participantIds = participants.map(p => (p.includes('@') ? p : `${p}@c.us`));
    await (chat as unknown as GroupChat).addParticipants(participantIds);
  }

  async removeParticipants(groupId: string, participants: string[]): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error('Chat is not a group');
    }
    const participantIds = participants.map(p => (p.includes('@') ? p : `${p}@c.us`));
    await (chat as unknown as GroupChat).removeParticipants(participantIds);
  }

  async promoteParticipants(groupId: string, participants: string[]): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error('Chat is not a group');
    }
    const participantIds = participants.map(p => (p.includes('@') ? p : `${p}@c.us`));
    await (chat as unknown as GroupChat).promoteParticipants(participantIds);
  }

  async demoteParticipants(groupId: string, participants: string[]): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error('Chat is not a group');
    }
    const participantIds = participants.map(p => (p.includes('@') ? p : `${p}@c.us`));
    await (chat as unknown as GroupChat).demoteParticipants(participantIds);
  }

  async leaveGroup(groupId: string): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error('Chat is not a group');
    }
    await (chat as unknown as GroupChat).leave();
  }

  async setGroupSubject(groupId: string, subject: string): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error('Chat is not a group');
    }
    await (chat as unknown as GroupChat).setSubject(subject);
  }

  async setGroupDescription(groupId: string, description: string): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error('Chat is not a group');
    }
    await (chat as unknown as GroupChat).setDescription(description);
  }

  // Reactions (Phase 3)
  async reactToMessage(chatId: string, messageId: string, emoji: string): Promise<void> {
    await this.ensureReady(30000);
    const message = await this.client!.getMessageById(messageId);
    if (!message) {
      throw new Error(`Message ${messageId} not found in chat ${chatId}`);
    }
    await (message as MessageWithReactions).react(emoji);
    this.logger.log(`Reacted to message ${messageId} with ${emoji || '(removed)'}`);
  }

  async getMessageReactions(chatId: string, messageId: string): Promise<MessageReaction[]> {
    await this.ensureReady(30000);
    const message = await this.client!.getMessageById(messageId);
    if (!message) {
      throw new Error(`Message ${messageId} not found in chat ${chatId}`);
    }
    const msgWithReactions = message as MessageWithReactions;
    if (!msgWithReactions.hasReaction) {
      return [];
    }
    const reactions = await msgWithReactions.getReactions();
    if (!reactions) {
      return [];
    }
    // Map reactions to our interface format
    const result: MessageReaction[] = [];

    for (const r of reactions) {
      result.push({
        emoji: String(r.id),
        senders: (r.senders || []).map(s => ({
          senderId: String(s.senderId),
          emoji: String(s.reaction),
          timestamp: Number(s.timestamp),
        })),
      });
    }
    return result;
  }

  // Labels (Phase 3) - WhatsApp Business only
  async getLabels(): Promise<Label[]> {
    await this.ensureReady(30000);
    const labels = await (this.client as unknown as BusinessClient).getLabels();
    if (!labels) {
      return [];
    }

    return labels.map(label => ({
      id: String(label.id),
      name: String(label.name),
      hexColor: String(label.hexColor),
    }));
  }

  async getLabelById(labelId: string): Promise<Label | null> {
    await this.ensureReady(30000);
    const label = await (this.client as unknown as BusinessClient).getLabelById(labelId);
    if (!label) {
      return null;
    }
    return {
      id: String(label.id),
      name: String(label.name),
      hexColor: String(label.hexColor),
    };
  }

  async getChatLabels(chatId: string): Promise<Label[]> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(chatId);
    const labels = await (chat as unknown as GroupChat).getLabels();
    if (!labels) {
      return [];
    }

    return labels.map(label => ({
      id: String(label.id),
      name: String(label.name),
      hexColor: String(label.hexColor),
    }));
  }

  async addLabelToChat(chatId: string, labelId: string): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(chatId);
    await (chat as unknown as GroupChat).addLabel(labelId);
    this.logger.log(`Added label ${labelId} to chat ${chatId}`);
  }

  async removeLabelFromChat(chatId: string, labelId: string): Promise<void> {
    await this.ensureReady(30000);
    const chat = await this.client!.getChatById(chatId);
    await (chat as unknown as GroupChat).removeLabel(labelId);
    this.logger.log(`Removed label ${labelId} from chat ${chatId}`);
  }

  // Channels/Newsletter (Phase 3)
  async getSubscribedChannels(): Promise<Channel[]> {
    await this.ensureReady(30000);
    const channels = await (this.client as unknown as BusinessClient).getChannels();
    if (!channels) {
      return [];
    }
    return channels.map((ch: WwjsChannelData) => ({
      id: String(typeof ch.id === 'object' ? ch.id._serialized : ch.id),
      name: String(ch.name || ''),
      description: ch.description ? String(ch.description) : undefined,
      inviteCode: ch.inviteCode ? String(ch.inviteCode) : undefined,
      subscriberCount: ch.subscriberCount ? Number(ch.subscriberCount) : undefined,
      verified: ch.verified ? Boolean(ch.verified) : undefined,
    }));
  }

  async getChannelById(channelId: string): Promise<Channel | null> {
    await this.ensureReady(30000);
    try {
      const ch = await (this.client as unknown as BusinessClient).getChannelById(channelId);
      if (!ch) {
        return null;
      }
      return {
        id: String(typeof ch.id === 'object' ? ch.id._serialized : ch.id),
        name: String(ch.name || ''),
        description: ch.description ? String(ch.description) : undefined,
        inviteCode: ch.inviteCode ? String(ch.inviteCode) : undefined,
        subscriberCount: ch.subscriberCount ? Number(ch.subscriberCount) : undefined,
        verified: ch.verified ? Boolean(ch.verified) : undefined,
      };
    } catch (error) {
      this.logger.warn(`Failed to get channel: ${channelId}`, String(error));
      return null;
    }
  }

  async subscribeToChannel(inviteCode: string): Promise<Channel> {
    await this.ensureReady(30000);
    const ch = await (this.client as unknown as BusinessClient).subscribeToChannel(inviteCode);
    this.logger.log(`Subscribed to channel with invite code: ${inviteCode}`);
    return {
      id: String(typeof ch.id === 'object' ? ch.id._serialized : ch.id),
      name: String(ch.name || ''),
      description: ch.description ? String(ch.description) : undefined,
    };
  }

  async unsubscribeFromChannel(channelId: string): Promise<void> {
    await this.ensureReady(30000);
    await (this.client as unknown as BusinessClient).unsubscribeFromChannel(channelId);
    this.logger.log(`Unsubscribed from channel: ${channelId}`);
  }

  async getChannelMessages(channelId: string, limit: number = 50): Promise<ChannelMessage[]> {
    await this.ensureReady(30000);
    try {
      const ch = await (this.client as unknown as BusinessClient).getChannelById(channelId);
      if (!ch) {
        throw new Error(`Channel ${channelId} not found`);
      }
      const messages = await ch.fetchMessages({ limit });
      if (!messages) {
        return [];
      }
      return messages.map(msg => ({
        id: String(typeof msg.id === 'object' ? msg.id._serialized : msg.id),
        body: String(msg.body || ''),
        timestamp: Number(msg.timestamp),
        hasMedia: Boolean(msg.hasMedia),
        mediaUrl: msg.mediaUrl ? String(msg.mediaUrl) : undefined,
      }));
    } catch (error) {
      this.logger.error(`Failed to get channel messages: ${String(error)}`);
      return [];
    }
  }

  // ========== Gap Quick Wins Implementation ==========

  // Delete Message
  async deleteMessage(chatId: string, messageId: string, forEveryone: boolean = true): Promise<void> {
    await this.ensureReady(30000);
    const message = await this.client!.getMessageById(messageId);
    if (!message) {
      throw new Error(`Message ${messageId} not found in chat ${chatId}`);
    }

    await this.client!.pupPage!.evaluate(
      async (msgId: string, targetChatId: string, everyone: boolean) => {
        interface PageMsg {
          id: { fromMe: boolean };
        }
        interface PageWindow {
          require: (m: string) => unknown;
          WWebJS: {
            compareWwebVersions: (a: string, op: string, b: string) => boolean;
            getChat: (id: string, opts: { getAsModel: boolean }) => Promise<unknown>;
          };
          Debug: { VERSION: string };
        }
        const w = window as unknown as PageWindow;
        try {
          const Collections = w.require('WAWebCollections') as {
            Msg: {
              get: (id: string) => PageMsg | undefined;
              getMessagesById: (ids: string[]) => Promise<{ messages?: PageMsg[] } | undefined>;
            };
          };
          const rawMsg = Collections.Msg.get(msgId) ?? (await Collections.Msg.getMessagesById([msgId]))?.messages?.[0];
          if (!rawMsg) throw new Error('message not found');

          // `Collections.Chat.find` now throws (`this.findImpl is not a
          // function`), so resolve the chat the same way WhatsApp Web's own
          // send path does: via findOrCreateLatestChat.
          const chat = await w.WWebJS.getChat(targetChatId, { getAsModel: false });
          if (!chat) throw new Error('chat not found');

          const Capability = w.require('WAWebMsgActionCapability') as {
            canSenderRevokeMsg: (m: PageMsg) => boolean;
            canAdminRevokeMsg: (m: PageMsg) => boolean;
          };
          const canRevoke = Capability.canSenderRevokeMsg(rawMsg) || Capability.canAdminRevokeMsg(rawMsg);

          const Cmd = (
            w.require('WAWebCmd') as {
              Cmd: {
                sendRevokeMsgs: (chat: unknown, msgs: unknown, opts: unknown) => unknown;
                sendDeleteMsgs: (chat: unknown, msgs: unknown, clearMedia: unknown) => unknown;
              };
            }
          ).Cmd;
          const useNewApi = w.WWebJS.compareWwebVersions(w.Debug.VERSION, '>=', '2.3000.0');

          if (everyone && canRevoke) {
            return useNewApi
              ? Cmd.sendRevokeMsgs(chat, { list: [rawMsg], type: 'message' }, { clearMedia: true })
              : Cmd.sendRevokeMsgs(chat, [rawMsg], {
                  clearMedia: true,
                  type: rawMsg.id.fromMe ? 'Sender' : 'Admin',
                });
          }

          return useNewApi
            ? Cmd.sendDeleteMsgs(chat, { list: [rawMsg], type: 'message' }, true)
            : Cmd.sendDeleteMsgs(chat, [rawMsg], true);
        } catch (e) {
          const err = e as Error;
          const stack = err?.stack || err?.message || 'unknown error';
          throw new Error(`delete failed [chat=${targetChatId}]: ${stack}`, { cause: e });
        }
      },
      messageId,
      chatId,
      forEveryone,
    );

    this.logger.log(`Deleted message ${messageId} from chat ${chatId} (forEveryone: ${forEveryone})`);
  }

  // Get Profile Picture
  async getProfilePicture(contactId: string): Promise<string | null> {
    await this.ensureReady(30000);
    try {
      const url = await this.client!.getProfilePicUrl(contactId);
      return url || null;
    } catch (error) {
      this.logger.warn(`Failed to get profile picture for ${contactId}: ${String(error)}`);
      return null;
    }
  }

  // Block Contact
  async blockContact(contactId: string): Promise<void> {
    await this.ensureReady(30000);
    const contact = await this.client!.getContactById(contactId);
    await contact.block();
    this.logger.log(`Blocked contact ${contactId}`);
  }

  // Unblock Contact
  async unblockContact(contactId: string): Promise<void> {
    await this.ensureReady(30000);
    const contact = await this.client!.getContactById(contactId);
    await contact.unblock();
    this.logger.log(`Unblocked contact ${contactId}`);
  }

  // Get Group Invite Code
  async getGroupInviteCode(groupId: string): Promise<string> {
    await this.ensureReady(30000);
    await this.ensureLazyModule('WAWebMexFetchGroupInviteCodeJob');
    await this.ensureLazyModule('WAWebGroupInviteJob');
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error(`${groupId} is not a group`);
    }
    const inviteCode = await (chat as unknown as GroupChat).getInviteCode();
    this.logger.log(`Got invite code for group ${groupId}`);
    return String(inviteCode);
  }

  // Revoke Group Invite Code
  async revokeGroupInviteCode(groupId: string): Promise<string> {
    await this.ensureReady(30000);
    await this.ensureLazyModule('WAWebMexFetchGroupInviteCodeJob');
    await this.ensureLazyModule('WAWebGroupInviteJob');
    const chat = await this.client!.getChatById(groupId);
    if (!chat.isGroup) {
      throw new Error(`${groupId} is not a group`);
    }
    const newCode = await (chat as unknown as GroupChat).revokeInvite();
    this.logger.log(`Revoked invite code for group ${groupId}, new code generated`);
    return String(newCode);
  }

  // ========== Status/Stories (Phase 3) ==========
  // Note: These are stub implementations - whatsapp-web.js has limited Status API support
  /* eslint-disable @typescript-eslint/no-unused-vars */

  async getContactStatuses(): Promise<Status[]> {
    await this.ensureReady(30000);
    // whatsapp-web.js has limited Status API support
    // This is a stub that can be enhanced when the library adds support
    this.logger.warn('getContactStatuses not fully implemented in whatsapp-web.js');
    return [];
  }

  async getContactStatus(_contactId: string): Promise<Status[]> {
    await this.ensureReady(30000);
    this.logger.warn('getContactStatus not fully implemented in whatsapp-web.js');
    return [];
  }

  async postTextStatus(_text: string, _options?: TextStatusOptions): Promise<StatusResult> {
    await this.ensureReady(30000);
    // whatsapp-web.js doesn't have native status posting
    // This would require using the underlying WhatsApp Web API directly
    throw new Error('postTextStatus not yet implemented in whatsapp-web.js adapter');
  }

  async postImageStatus(_media: MediaInput, _caption?: string): Promise<StatusResult> {
    await this.ensureReady(30000);
    throw new Error('postImageStatus not yet implemented in whatsapp-web.js adapter');
  }

  async postVideoStatus(_media: MediaInput, _caption?: string): Promise<StatusResult> {
    await this.ensureReady(30000);
    throw new Error('postVideoStatus not yet implemented in whatsapp-web.js adapter');
  }

  async deleteStatus(_statusId: string): Promise<void> {
    await this.ensureReady(30000);
    throw new Error('deleteStatus not yet implemented in whatsapp-web.js adapter');
  }

  // ========== Catalog (Phase 3) ==========

  async getCatalog(): Promise<Catalog | null> {
    await this.ensureReady(30000);
    // whatsapp-web.js doesn't have native Catalog API support
    this.logger.warn('getCatalog not implemented in whatsapp-web.js adapter');
    return null;
  }

  async getProducts(_options?: ProductQueryOptions): Promise<PaginatedProducts> {
    await this.ensureReady(30000);
    this.logger.warn('getProducts not implemented in whatsapp-web.js adapter');
    return {
      products: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    };
  }

  async getProduct(_productId: string): Promise<Product | null> {
    await this.ensureReady(30000);
    this.logger.warn('getProduct not implemented in whatsapp-web.js adapter');
    return null;
  }

  async sendProduct(_chatId: string, _productId: string, _body?: string): Promise<MessageResult> {
    await this.ensureReady(30000);
    throw new Error('sendProduct not yet implemented in whatsapp-web.js adapter');
  }

  async sendCatalog(_chatId: string, _body?: string): Promise<MessageResult> {
    await this.ensureReady(30000);
    throw new Error('sendCatalog not yet implemented in whatsapp-web.js adapter');
  }

  /* eslint-enable @typescript-eslint/no-unused-vars */

  private async ensureReady(timeoutMs = 0): Promise<void> {
    if (this.status === EngineStatus.READY && this.client) {
      await this.installPagePatches();
      return;
    }

    if (this.status === EngineStatus.FAILED) {
      throw new Error('WhatsApp client is in failed state');
    }

    if (timeoutMs > 0) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (this.status === EngineStatus.READY && this.client) {
          await this.installPagePatches();
          return;
        }
        await new Promise(r => setTimeout(r, 200));
      }
    }

    throw new Error('WhatsApp client is not ready');
  }

  /**
   * Hardens page-side helpers against WhatsApp Web internal getters that now
   * throw for certain chats (e.g. `chat.formattedTitle`), which otherwise
   * breaks `getChatById`/`getChats` and every group/label operation.
   * Idempotent and re-applied after navigations/authentications.
   */
  private async installPagePatches(): Promise<void> {
    if (this.pagePatched || !this.client?.pupPage) return;
    try {
      await this.client.pupPage.evaluate(() => {
        const w = window as unknown as {
          WWebJS?: Record<string, unknown> & { __waAutomationPatched?: boolean };
        };
        const WWebJS = w.WWebJS as
          | { getChatModel?: (chat: unknown, opts?: unknown) => Promise<unknown>; __waAutomationPatched?: boolean }
          | undefined;
        if (!WWebJS || WWebJS.__waAutomationPatched) return;

        const orig = WWebJS.getChatModel;
        if (typeof orig === 'function') {
          WWebJS.getChatModel = async function (chat: unknown, opts: unknown) {
            if (!chat) return null;
            try {
              return await orig(chat, opts);
            } catch (firstError) {
              try {
                const c = chat as Record<string, unknown> & {
                  name?: string;
                  id?: { user?: string; _serialized?: string };
                };
                const fallback = c.name || c.id?.user || c.id?._serialized || '';
                Object.defineProperty(c, 'formattedTitle', {
                  value: fallback,
                  configurable: true,
                  writable: true,
                });
              } catch {
                /* ignore */
              }
              try {
                return await orig(chat, opts);
              } catch (secondError) {
                const toStr = (err: unknown): string => {
                  const e = err as Error;
                  return e?.stack || e?.message || 'unknown error';
                };
                throw new Error(`getChatModel failed: ${toStr(secondError)} || first: ${toStr(firstError)}`, {
                  cause: secondError,
                });
              }
            }
          };
        }

        // WA Web 2.3000+ media fix (upstream issue #201922): processMediaData
        // returns a MediaData model whose enumerable private `__x_id` collides
        // with the outgoing Msg model's internal id when spread in
        // WWebJS.sendMessage, so getValidatedSender throws "Data passed to
        // getter must include an id property ...". Strip it from the model and
        // from its toJSON output.
        const WW = WWebJS as unknown as {
          processMediaData?: (...a: unknown[]) => Promise<Record<string, unknown> | undefined>;
          __waAutomationMediaPatched?: boolean;
        };
        if (typeof WW.processMediaData === 'function' && !WW.__waAutomationMediaPatched) {
          const origProcessMediaData = WW.processMediaData;
          WW.processMediaData = async (...args: unknown[]) => {
            const mediaData = await origProcessMediaData(...args);
            try {
              if (mediaData && typeof mediaData === 'object') {
                delete mediaData.__x_id;
                const raw = mediaData as Record<string, unknown> & {
                  toJSON?: (...j: unknown[]) => Record<string, unknown>;
                };
                const origToJSON = raw.toJSON;
                if (typeof origToJSON === 'function') {
                  raw.toJSON = (...jArgs: unknown[]) => {
                    const out = origToJSON.apply(raw, jArgs);
                    if (out && typeof out === 'object') {
                      delete out.__x_id;
                    }
                    return out;
                  };
                }
              }
            } catch {
              /* ignore */
            }
            return mediaData;
          };
          WW.__waAutomationMediaPatched = true;
        }

        // WhatsApp Web >= 2.3000 splits its module graph into resource bundles
        // the Bootloader fetches on demand, so some modules (e.g. the forward
        // job) are absent from the registry until the UI needs them, making
        // `window.require(...)` resolve to undefined. Ask the Bootloader for
        // the bundle that defines them before use.
        const LAZY: Record<string, string[]> = {
          WAWebChatForwardMessage: [
            'WAWebMediaForwardMediaMsg',
            'WAWebForwardMessageFlow.react',
            'WAWebForwardMessageModal.react',
          ],
          WAWebForwardMessagesToChat: [
            'WAWebMediaForwardMediaMsg',
            'WAWebForwardMessageFlow.react',
            'WAWebForwardMessageModal.react',
          ],
          WAWebGroupCreateJob: ['WAWebNewGroupFlow.react'],
          WAWebMexFetchGroupInviteCodeJob: ['WAWebGroupInviteLinkDrawer.react'],
          WAWebGroupInviteJob: ['WAWebGroupInviteLinkDrawer.react'],
          WAWebGroupGetCommunityParticipantsJob: ['WAWebViewCommunityMembersModal.react'],
        };
        const g = window as unknown as {
          require?: (id: string) => unknown;
          importNamespace?: (id: string) => unknown;
          __waAutomationEnsureLazyModule?: (id: string) => Promise<boolean>;
        };
        const req = (id: string): unknown => {
          try {
            if (typeof g.require === 'function') return g.require(id);
          } catch {
            /* ignore */
          }
          try {
            if (typeof g.importNamespace === 'function') return g.importNamespace(id);
          } catch {
            /* ignore */
          }
          return undefined;
        };
        const isRegistered = (id: string): boolean => {
          try {
            return Boolean(req(id));
          } catch {
            return false;
          }
        };
        g.__waAutomationEnsureLazyModule = async (moduleId: string): Promise<boolean> => {
          if (isRegistered(moduleId)) return true;
          const comps = LAZY[moduleId] || [];
          if (comps.length === 0) return false;

          type LoadModules = (components: string[], callback: () => void, context: string) => void;
          type Bootloader = {
            loadModules?: LoadModules;
            default?: { loadModules?: LoadModules };
            __debug?: { componentMap?: { has?: (name: string) => boolean } };
          };
          const rawBootloader = req('Bootloader') as Bootloader | undefined;
          let bootloader = rawBootloader;
          if (
            bootloader &&
            typeof bootloader.loadModules !== 'function' &&
            bootloader.default &&
            typeof bootloader.default.loadModules === 'function'
          ) {
            bootloader = bootloader.default;
          }
          if (!bootloader || typeof bootloader.loadModules !== 'function') {
            return isRegistered(moduleId);
          }
          const load = bootloader.loadModules.bind(bootloader);

          let candidates = comps;
          try {
            const componentMap = bootloader.__debug?.componentMap;
            if (componentMap && typeof componentMap.has === 'function') {
              const has = componentMap.has;
              candidates = comps.filter(c => has(c));
            }
          } catch {
            /* ignore */
          }

          for (const component of candidates) {
            if (isRegistered(moduleId)) return true;
            await new Promise<void>(resolve => {
              let done = false;
              const finish = (): void => {
                if (!done) {
                  done = true;
                  clearTimeout(timer);
                  resolve();
                }
              };
              const timer = setTimeout(finish, 30000);
              try {
                load([component], finish, 'WhatsAppAutomation');
              } catch {
                finish();
              }
            });
            if (isRegistered(moduleId)) return true;
          }
          return isRegistered(moduleId);
        };

        // WA Web 2.3000+ renamed MsgKey's `_serialized` to `$1`. Restore the
        // old accessor on the prototype so page-side lookups (Msg.get, reply,
        // edit, ...) keep working. Mirrors upstream PR #201871.
        try {
          const msgKeyProto = (req('WAWebMsgKey') as { prototype?: Record<string, unknown> } | undefined)?.prototype;
          if (msgKeyProto && !Object.getOwnPropertyDescriptor(msgKeyProto, '_serialized')) {
            Object.defineProperty(msgKeyProto, '_serialized', {
              get(this: { $1?: string; toString?: () => string }) {
                if (typeof this.$1 === 'string' && this.$1) return this.$1;
                return typeof this.toString === 'function' ? this.toString() : undefined;
              },
              set(this: Record<string, unknown>, value: string) {
                Object.defineProperty(this, '_serialized', {
                  value,
                  writable: true,
                  enumerable: true,
                  configurable: true,
                });
              },
              configurable: true,
            });
          }
        } catch {
          /* ignore */
        }

        WWebJS.__waAutomationPatched = true;
      });
      this.pagePatched = true;
    } catch (error) {
      this.logger.warn(`Failed to install page patches: ${String(error)}`);
    }
  }

  /**
   * Ask WhatsApp Web's Bootloader to fetch the resource bundle that defines a
   * lazily-loaded module (WA >= 2.3000), so `window.require(...)` can resolve
   * it. Without this, modules like WAWebChatForwardMessage stay undefined and
   * every forward fails.
   */
  private async ensureLazyModule(moduleId: string): Promise<void> {
    if (!this.client?.pupPage) return;
    try {
      await this.installPagePatches();
      const ok = await this.client.pupPage.evaluate(async (id: string) => {
        const g = window as unknown as {
          __waAutomationEnsureLazyModule?: (m: string) => Promise<boolean>;
        };
        if (typeof g.__waAutomationEnsureLazyModule !== 'function') return false;
        return await g.__waAutomationEnsureLazyModule(id);
      }, moduleId);
      if (!ok) {
        this.logger.warn(`Lazy WhatsApp module ${moduleId} could not be registered on page`);
      }
    } catch (error) {
      this.logger.warn(`Failed to ensure lazy module ${moduleId}: ${String(error)}`);
    }
  }

  /**
   * whatsapp-web.js sendMessage() can resolve with `undefined` and Message.id
   * may be a raw WAWeb model (serialized id under `$1`) instead of a MessageId.
   * Extract the serialized id from either shape.
   */
  private extractSerializedId(id: unknown): string | undefined {
    if (!id || typeof id !== 'object') return undefined;
    const raw = id as { _serialized?: unknown; $1?: unknown };
    if (typeof raw._serialized === 'string' && raw._serialized) return raw._serialized;
    if (typeof raw.$1 === 'string' && raw.$1) return raw.$1;
    return undefined;
  }

  /**
   * sendMessage() can resolve with `undefined` even though the message was
   * delivered (internal `Msg.get()` race, aggravated by the @lid migration).
   * Never re-send in that case: capture the outgoing message from the
   * `message_create` event (matched by body when available).
   */
  private toMessageResult(msg: { id?: unknown; timestamp?: number }): MessageResult {
    return {
      id: this.extractSerializedId(msg?.id) ?? '',
      timestamp: msg.timestamp || Math.floor(Date.now() / 1000),
    };
  }

  private waitForMessageCreated(
    chatId: string,
    expected?: { text?: string },
    timeoutMs = 40000,
  ): Promise<MessageResult> {
    return new Promise((resolve, reject) => {
      const client = this.client;

      const handler = (msg: { fromMe?: boolean; body?: string; id?: unknown; timestamp?: number }) => {
        if (!msg.fromMe) return;
        const id = this.extractSerializedId(msg.id);
        if (!id) return;
        if (expected?.text !== undefined && msg.body !== expected.text) return;
        clearTimeout(timer);
        client?.removeListener('message_create', handler);
        resolve({ id, timestamp: msg.timestamp || Math.floor(Date.now() / 1000) });
      };

      const timer = setTimeout(() => {
        client?.removeListener('message_create', handler);
        reject(new Error(`Timed out waiting for message to be created in ${chatId}`));
      }, timeoutMs);

      client?.on('message_create', handler);
    });
  }

  private async withRetry<T>(
    fn: (helpers: { waitReady: (timeoutMs?: number) => Promise<void> }) => Promise<T>,
    maxRetries = 5,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        return await fn({
          waitReady: (timeoutMs = 30000) => this.ensureReady(timeoutMs),
        });
      } catch (error: unknown) {
        lastError = error;
        const msg = error instanceof Error ? error.message : String(error);
        const isRetryable =
          msg.includes('detached Frame') ||
          msg.includes('detached') ||
          msg.includes('not ready') ||
          msg.includes('Timeout') ||
          msg.includes('Protocol error');
        if (isRetryable && attempt < maxRetries - 1) {
          const delay = 2000 * Math.pow(1.5, attempt);
          this.logger.warn(
            `Transient error, retrying in ${Math.round(delay)}ms (attempt ${attempt + 1}/${maxRetries}): ${msg}`,
          );
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }
}
