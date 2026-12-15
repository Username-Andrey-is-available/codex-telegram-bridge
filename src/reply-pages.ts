import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface SavedReplyPages {
  chatId: number;
  id: string;
  pages: string[];
  title: string;
}

export class ReplyPageStore {
  private readonly directory: string;

  constructor(dataDir: string) {
    this.directory = path.join(dataDir, "reply-pages");
  }

  async save(chatId: number, title: string, pages: string[]): Promise<SavedReplyPages> {
    const reply = { chatId, id: crypto.randomBytes(8).toString("hex"), pages, title };
    await fs.mkdir(this.directory, { recursive: true });
    await fs.writeFile(path.join(this.directory, `${reply.id}.json`), JSON.stringify(reply), { encoding: "utf8", flag: "wx" });
    return reply;
  }

  async get(chatId: number, id: string): Promise<SavedReplyPages | null> {
    if (!/^[a-f0-9]{16}$/.test(id)) return null;
    try {
      const reply = JSON.parse(await fs.readFile(path.join(this.directory, `${id}.json`), "utf8")) as SavedReplyPages;
      if (reply.chatId !== chatId || reply.id !== id || typeof reply.title !== "string" ||
          !Array.isArray(reply.pages) || !reply.pages.length || !reply.pages.every(page => typeof page === "string")) return null;
      return reply;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    }
  }
}
