import type { Channel, LunchMonitorConfig } from "../config/schema";
import type { AlertNotification } from "../alerts/types";
import type { NotificationResult, SendResult } from "./types";
import { EmailSender } from "./email";
import { SmsGatewaySender } from "./sms-gateway";
import { NtfySender } from "./ntfy";

export { EmailSender } from "./email";
export { SmsGatewaySender } from "./sms-gateway";
export { NtfySender } from "./ntfy";
export * from "./types";
export * from "./templates";

/**
 * Notification dispatcher that routes alerts to configured channels.
 */
export class NotificationDispatcher {
  private emailSender?: EmailSender;
  private smsSender?: SmsGatewaySender;
  private ntfySender?: NtfySender;
  private currency: string;

  constructor(config: LunchMonitorConfig) {
    this.currency = config.settings.currency ?? "USD";

    // Initialize email sender if configured
    if (config.notifications.email?.enabled) {
      this.emailSender = new EmailSender(
        config.notifications.email,
        this.currency
      );
    }

    // Initialize SMS sender if configured (requires email for SMTP)
    if (
      config.notifications.sms?.enabled &&
      config.notifications.email
    ) {
      this.smsSender = new SmsGatewaySender(
        config.notifications.sms,
        config.notifications.email,
        this.currency
      );
    }

    if (config.notifications.ntfy?.enabled) {
      this.ntfySender = new NtfySender(config.notifications.ntfy, this.currency);
    }
  }

  /**
   * Send notifications for all alerts.
   * Groups email notifications into a summary; sends SMS and ntfy pushes individually.
   */
  async sendAll(notifications: AlertNotification[]): Promise<NotificationResult> {
    const results: SendResult[] = [];

    // Group notifications by channel
    const emailNotifications = notifications.filter((n) =>
      n.channels.includes("email")
    );
    const smsNotifications = notifications.filter((n) =>
      n.channels.includes("sms")
    );
    const ntfyNotifications = notifications.filter((n) =>
      n.channels.includes("ntfy")
    );

    // Send email summary
    if (this.emailSender && emailNotifications.length > 0) {
      const emailResults = await this.emailSender.sendSummary(emailNotifications);
      results.push(...emailResults);
    }

    // Send individual SMS
    if (this.smsSender && smsNotifications.length > 0) {
      const smsResults = await this.smsSender.sendAll(smsNotifications);
      results.push(...smsResults);
    }

    if (this.ntfySender && ntfyNotifications.length > 0) {
      results.push(...(await this.ntfySender.sendAll(ntfyNotifications)));
    }

    const sent = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;

    return { sent, failed, results };
  }

  /**
   * Send a single notification to specified channels.
   */
  async send(
    notification: AlertNotification,
    channels?: Channel[]
  ): Promise<NotificationResult> {
    const activeChannels = channels ?? notification.channels;
    const results: SendResult[] = [];

    if (activeChannels.includes("email") && this.emailSender) {
      const emailResults = await this.emailSender.send(notification);
      results.push(...emailResults);
    }

    if (activeChannels.includes("sms") && this.smsSender) {
      const smsResults = await this.smsSender.send(notification);
      results.push(...smsResults);
    }

    if (activeChannels.includes("ntfy") && this.ntfySender) {
      results.push(...(await this.ntfySender.send(notification)));
    }

    const sent = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;

    return { sent, failed, results };
  }

  /**
   * Send test notifications to verify configuration.
   */
  async sendTest(channel: Channel): Promise<NotificationResult> {
    const results: SendResult[] = [];

    if (channel === "email" && this.emailSender) {
      const emailResults = await this.emailSender.sendTest();
      results.push(...emailResults);
    }

    if (channel === "sms" && this.smsSender) {
      const smsResults = await this.smsSender.sendTest();
      results.push(...smsResults);
    }

    if (channel === "ntfy" && this.ntfySender) {
      results.push(...(await this.ntfySender.sendTest()));
    }

    const sent = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;

    return { sent, failed, results };
  }

  /**
   * Verify all configured channels.
   */
  async verify(): Promise<{ email?: boolean; sms?: boolean }> {
    const result: { email?: boolean; sms?: boolean } = {};

    if (this.emailSender) {
      result.email = await this.emailSender.verify();
    }

    // SMS uses same SMTP, so verification is the same
    if (this.smsSender && this.emailSender) {
      result.sms = await this.emailSender.verify();
    }

    return result;
  }

  /**
   * Close all transport connections.
   */
  close(): void {
    this.emailSender?.close();
    this.smsSender?.close();
  }
}
