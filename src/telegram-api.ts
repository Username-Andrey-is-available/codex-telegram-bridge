import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";

export interface TelegramUser {
  first_name?: string;
  id: number;
  is_bot?: boolean;
  language_code?: string;
  username?: string;
}

export type User = TelegramUser;

export interface TelegramChat {
  id: number;
  type: string;
}

export interface TelegramDocument {
  file_id: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_size?: number;
  height: number;
  width: number;
}

export interface TelegramVoice {
  duration?: number;
  file_id: string;
  file_size?: number;
  mime_type?: string;
}

export interface Message {
  caption?: string;
  chat: TelegramChat;
  document?: TelegramDocument;
  from?: TelegramUser;
  message_id: number;
  photo?: TelegramPhotoSize[];
  text?: string;
  voice?: TelegramVoice;
}

export interface CallbackQuery {
  data?: string;
  from: TelegramUser;
  id: string;
  message?: Message;
}

export interface InlineKeyboardButton {
  callback_data?: string;
  text: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export type InlineKeyboardMarkup = TelegramInlineKeyboardMarkup;

export interface SendMessageOptions {
  parse_mode?: "HTML";
  link_preview_options?: { is_disabled: boolean };
  reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface SendMediaOptions {
  caption?: string;
  reply_markup?: TelegramInlineKeyboardMarkup;
}

interface AnswerCallbackQueryOptions {
  text?: string;
}

interface EditMessageTextOptions extends SendMessageOptions {
  chat_id: number;
  message_id: number;
  reply_markup?: TelegramInlineKeyboardMarkup;
}

interface GetFileResult {
  file_path?: string;
}

interface TelegramApiResponse<T> {
  description?: string;
  ok: boolean;
  result: T;
}

interface TelegramUpdate {
  callback_query?: CallbackQuery;
  message?: Message;
  update_id: number;
}

interface TelegramBotOptions {
  polling?: boolean;
}

type PollingErrorListener = (error: unknown) => void;
type CallbackQueryListener = (query: CallbackQuery) => void;
type MessageListener = (message: Message) => void;
type TelegramEventName = "callback_query" | "message" | "polling_error" | "webhook_error";
type TextListener = (message: Message, match: RegExpExecArray | null) => void;

interface RegisteredTextListener {
  listener: TextListener;
  regex: RegExp;
}

export default class TelegramBot {
  private readonly apiBaseUrl: string;
  private readonly emitter = new EventEmitter();
  private readonly fileBaseUrl: string;
  private offset = 0;
  private readonly textListeners: RegisteredTextListener[] = [];
  private pollingAbortController: AbortController | null = null;
  private pollingStarted = false;

  constructor(token: string, options: TelegramBotOptions = {}) {
    this.apiBaseUrl = `https://api.telegram.org/bot${token}`;
    this.fileBaseUrl = `https://api.telegram.org/file/bot${token}`;

    if (options.polling) {
      void this.startPolling();
    }
  }

  on(event: "message", listener: MessageListener): void;
  on(event: "callback_query", listener: CallbackQueryListener): void;
  on(event: "polling_error" | "webhook_error", listener: PollingErrorListener): void;
  on(event: TelegramEventName, listener: CallbackQueryListener | MessageListener | PollingErrorListener): void {
    this.emitter.on(event, listener);
  }

  onText(regex: RegExp, listener: TextListener): void {
    this.textListeners.push({
      listener,
      regex
    });
  }

  async answerCallbackQuery(callbackQueryId: string, options: AnswerCallbackQueryOptions = {}): Promise<boolean> {
    await this.callApi("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text: options.text
    });

    return true;
  }

  async privateUsername(chatId: number): Promise<string | null> {
    const chat = await this.callApi<TelegramChat & { username?: string }>("getChat", { chat_id: chatId });
    return chat.type === "private" && chat.id === chatId ? chat.username ?? null : null;
  }

  async deleteWebHook(): Promise<boolean> {
    await this.callApi("deleteWebhook");
    return true;
  }

  async editMessageText(text: string, options: EditMessageTextOptions): Promise<boolean> {
    try {
      await this.callApi("editMessageText", {
        chat_id: options.chat_id,
        message_id: options.message_id,
        parse_mode: options.parse_mode,
        link_preview_options: options.link_preview_options,
        reply_markup: options.reply_markup,
        text
      });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("message is not modified")) throw error;
    }

    return true;
  }

  async getFileLink(fileId: string): Promise<string> {
    const file = await this.callApi<GetFileResult>("getFile", {
      file_id: fileId
    });

    if (!file.file_path) {
      throw new Error("Telegram did not return file_path for the requested file.");
    }

    return `${this.fileBaseUrl}/${file.file_path}`;
  }

  async sendMessage(chatId: number, text: string, options: SendMessageOptions = {}): Promise<Message> {
    return this.callApi<Message>("sendMessage", {
      chat_id: chatId,
      parse_mode: options.parse_mode,
      link_preview_options: options.link_preview_options,
      reply_markup: options.reply_markup,
      text
    });
  }

  async sendDocument(chatId: number, filePath: string, options: SendMediaOptions = {}): Promise<Message> {
    return this.callMultipart<Message>(
      "sendDocument",
      {
        caption: options.caption,
        chat_id: chatId,
        reply_markup: options.reply_markup
      },
      {
        fieldName: "document",
        filePath,
        mimeType: "application/octet-stream"
      }
    );
  }

  async sendPhoto(chatId: number, filePath: string, options: SendMediaOptions = {}): Promise<Message> {
    return this.callMultipart<Message>(
      "sendPhoto",
      {
        caption: options.caption,
        chat_id: chatId,
        reply_markup: options.reply_markup
      },
      {
        fieldName: "photo",
        filePath,
        mimeType: mimeTypeForPhotoPath(filePath)
      }
    );
  }

  async sendVoice(chatId: number, filePath: string, options: SendMediaOptions = {}): Promise<Message> {
    return this.callMultipart<Message>(
      "sendVoice",
      {
        caption: options.caption,
        chat_id: chatId,
        reply_markup: options.reply_markup
      },
      {
        fieldName: "voice",
        filePath,
        mimeType: "audio/ogg"
      }
    );
  }

  async startPolling(): Promise<void> {
    if (this.pollingStarted) {
      return;
    }

    this.pollingStarted = true;
    this.pollingAbortController = new AbortController();
    void this.pollLoop(this.pollingAbortController);
  }

  private async callApi<T = true>(method: string, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${this.apiBaseUrl}/${method}`, {
      body: payload ? JSON.stringify(payload) : undefined,
      headers: {
        "content-type": "application/json"
      },
      method: "POST",
      signal
    });

    const result = (await response.json().catch(() => null)) as TelegramApiResponse<T> | null;
    if (!response.ok || !result?.ok) {
      throw new Error(result?.description ? `Telegram API ${method}: ${result.description}` : `Telegram API ${method} failed with HTTP ${response.status}.`);
    }

    return result.result;
  }

  private async callMultipart<T = true>(
    method: string,
    fields: Record<string, unknown>,
    file: { fieldName: string; filePath: string; mimeType: string },
    signal?: AbortSignal
  ): Promise<T> {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null) {
        continue;
      }

      form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }

    const buffer = await fs.readFile(file.filePath);
    const blob = new Blob([new Uint8Array(buffer)], { type: file.mimeType });
    form.append(file.fieldName, blob, path.basename(file.filePath));

    const response = await fetch(`${this.apiBaseUrl}/${method}`, {
      body: form,
      method: "POST",
      signal
    });

    if (!response.ok) {
      throw new Error(`Telegram API ${method} failed with HTTP ${response.status}.`);
    }

    const result = (await response.json()) as TelegramApiResponse<T>;
    if (!result.ok) {
      throw new Error(result.description ? `Telegram API ${method}: ${result.description}` : `Telegram API ${method} failed.`);
    }

    return result.result;
  }

  private async dispatchCallbackQuery(query: CallbackQuery): Promise<void> {
    if (query.message?.chat.type !== "private" || query.message.chat.id !== query.from?.id) return;
    this.emitter.emit("callback_query", query);
  }

  private async dispatchMessage(message: Message): Promise<void> {
    if (message.chat.type !== "private" || message.chat.id !== message.from?.id) return;
    this.emitter.emit("message", message);

    if (!message.text) {
      return;
    }

    for (const entry of this.textListeners) {
      entry.regex.lastIndex = 0;
      const match = entry.regex.exec(message.text);
      if (!match) {
        continue;
      }

      entry.listener(message, match);
    }
  }

  private async pollLoop(controller: AbortController): Promise<void> {
    while (!controller.signal.aborted) {
      try {
        const updates = await this.callApi<TelegramUpdate[]>(
          "getUpdates",
          {
            allowed_updates: ["message", "callback_query"],
            offset: this.offset,
            timeout: 30
          },
          controller.signal
        );

        for (const update of updates) {
          this.offset = Math.max(this.offset, update.update_id + 1);

          if (update.message) {
            await this.dispatchMessage(update.message);
          }

          if (update.callback_query) {
            await this.dispatchCallbackQuery(update.callback_query);
          }
        }
      } catch (error) {
        if (controller.signal.aborted) {
          break;
        }

        this.emitter.emit("polling_error", error);
        await delay(2000);
      }
    }
  }
}

export namespace TelegramBot {
  export type InlineKeyboardMarkup = TelegramInlineKeyboardMarkup;
  export type User = TelegramUser;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function mimeTypeForPhotoPath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}
