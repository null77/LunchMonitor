import type { NtfyConfig } from "../config/schema";
import type { AlertNotification } from "../alerts/types";
import type { SendResult, NotificationSender } from "./types";
import { formatNtfyNotification } from "./templates";

const DEFAULT_SERVER = "https://ntfy.sh";
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Push notification sender for ntfy (https://ntfy.sh, or a self-hosted server).
 *
 * Publishes JSON to the server root rather than using headers, so titles and
 * messages can contain any Unicode (headers are limited to Latin-1).
 */
export class NtfySender implements NotificationSender {
  private readonly server: string;

  constructor(
    private readonly config: NtfyConfig,
    private readonly currency: string = "USD"
  ) {
    this.server = (config.server ?? DEFAULT_SERVER).replace(/\/+$/, "");
  }

  /**
   * Where pushes go, with the topic shortened. On a public server the topic
   * name is the only secret, so it shouldn't end up in logs in full.
   */
  get recipient(): string {
    const { topic } = this.config;
    return `${this.server}/${topic.slice(0, 3)}…`;
  }

  async send(notification: AlertNotification): Promise<SendResult[]> {
    return [await this.push(formatNtfyNotification(notification, this.currency))];
  }

  /** Send any text, such as a warning about LunchMonitor itself. */
  async push(content: { title: string; message: string; priority?: number; tags?: string[] }): Promise<SendResult> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.token) headers.Authorization = `Bearer ${this.config.token}`;

    try {
      const response = await fetch(this.server, {
        method: "POST",
        headers,
        body: JSON.stringify({ topic: this.config.topic, ...content }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        const body = (await response.text()).slice(0, 200);
        return this.failure(`ntfy returned ${response.status}: ${body}`);
      }
      const { id } = (await response.json().catch(() => ({}))) as { id?: string };
      return { success: true, channel: "ntfy", recipient: this.recipient, messageId: id };
    } catch (error) {
      return this.failure(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * One push per alert, so each can be read and dismissed on its own.
   */
  async sendAll(notifications: AlertNotification[]): Promise<SendResult[]> {
    const results: SendResult[] = [];
    for (const notification of notifications) {
      results.push(...(await this.send(notification)));
    }
    return results;
  }

  async sendTest(): Promise<SendResult[]> {
    return this.send({
      policyId: "test",
      policyName: "Test Policy",
      categoryId: 0,
      categoryName: "Test Category",
      budgetAmount: 500,
      spentAmount: 425,
      percentUsed: 85,
      remaining: 75,
      highestThreshold: 80,
      message: "This is a test notification from LunchMonitor",
      channels: ["ntfy"],
    });
  }

  private failure(error: string): SendResult {
    return { success: false, channel: "ntfy", recipient: this.recipient, error };
  }
}
