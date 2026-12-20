import {
  donationReceiptEmail,
  donationConfirmationEmail,
  subscriptionRenewedEmail,
  subscriptionPaymentFailedEmail,
  welcomeEmail,
  goalReachedEmail,
  getExplorerUrl,
  classifyFailure,
  describeInterval,
  formatAmount,
} from "../../services/email/templates";
import { renderBaseLayout } from "../../services/email/baseLayout";

describe("BaseLayout", () => {
  it("renders with header, body content, CTA and footer legal links", () => {
    const html = renderBaseLayout({
      title: "Test Email",
      preheader: "Snippet preview",
      heading: "Hello Developer",
      bodyHtml: "<p>This is test email body</p>",
      cta: { label: "Click Here", url: "https://supportme.app/action" },
      footerNotice: "Custom footer notice",
      unsubscribeUrl: "https://supportme.app/settings",
    });

    expect(html).toContain("Support");
    expect(html).toContain("Me");
    expect(html).toContain("Hello Developer");
    expect(html).toContain("This is test email body");
    expect(html).toContain("Click Here");
    expect(html).toContain("https://supportme.app/action");
    expect(html).toContain("Custom footer notice");
    expect(html).toContain("Privacy Policy");
    expect(html).toContain("Terms of Service");
    expect(html).toContain("Email Preferences");
  });
});

describe("Email Templates", () => {
  describe("donationReceiptEmail", () => {
    it("renders correctly for a named donor with message and txHash", () => {
      const email = donationReceiptEmail({
        creatorName: "sarah_artist",
        donorName: "Alice Wonderland",
        donorAddress: "GBX7...2XYZ",
        amount: 50.0,
        currency: "USDC",
        message: "Love your artwork, keep going!",
        timestamp: new Date("2026-04-15T12:00:00Z"),
        transactionHash: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
        dashboardUrl: "https://supportme.app/dashboard",
      });

      expect(email.subject).toContain("50 USDC");
      expect(email.subject).toContain("Alice Wonderland");
      expect(email.html).toContain("sarah_artist");
      expect(email.html).toContain("Love your artwork, keep going!");
      expect(email.html).toContain("50 USDC");
      expect(email.html).toContain("stellar.expert");
      expect(email.text).toContain("50 USDC");
      expect(email.text).toContain("Alice Wonderland");
      expect(email.text).toContain("Love your artwork, keep going!");
    });

    it("renders correctly for an anonymous donor with no message", () => {
      const email = donationReceiptEmail({
        creatorName: "open_source_dev",
        donorName: null,
        donorAddress: null,
        amount: 100,
        currency: "XLM",
        message: null,
        timestamp: new Date("2026-04-15T12:00:00Z"),
      });

      expect(email.subject).toBe("You received an anonymous donation of 100 XLM!");
      expect(email.html).toContain("New Anonymous Donation!");
      expect(email.html).toContain("An anonymous supporter");
      expect(email.html).toContain("No message was included with this donation.");
      expect(email.text).toContain("An anonymous supporter");
      expect(email.text).toContain("Supporter Message: (None included)");
    });

    it("handles address donor when name is missing", () => {
      const email = donationReceiptEmail({
        creatorName: "streamer",
        donorName: null,
        donorAddress: "GBX7ABCDEF1234567890XYZ",
        amount: 25,
        currency: "XLM",
        timestamp: new Date("2026-04-15T12:00:00Z"),
      });

      expect(email.subject).toContain("GBX7AB...890XYZ");
      expect(email.html).toContain("GBX7AB...890XYZ");
    });
  });

  describe("subscriptionRenewedEmail", () => {
    it("renders renewed recurring donation email with interval and tx hash", () => {
      const email = subscriptionRenewedEmail({
        creatorName: "coder",
        amount: 15,
        token: "USDC",
        intervalSecs: 2592000,
        manageUrl: "https://supportme.app/app/subscriptions",
        txHash: "1234567890abcdef1234567890abcdef",
        nextChargeAt: new Date("2026-05-15T12:00:00Z"),
      });

      expect(email.subject).toContain("monthly support for coder was renewed");
      expect(email.html).toContain("15 USDC");
      expect(email.html).toContain("Manage Subscription");
      expect(email.text).toContain("https://supportme.app/app/subscriptions");
    });
  });

  describe("subscriptionPaymentFailedEmail", () => {
    it("classifies allowance error and shows allowance fix copy", () => {
      const email = subscriptionPaymentFailedEmail({
        creatorName: "coder",
        amount: 15,
        token: "USDC",
        intervalSecs: 2592000,
        manageUrl: "https://supportme.app/app/subscriptions",
        error: "Error(Contract, #9) allowance expired",
      });

      expect(email.subject).toContain("Action needed: your donation to coder didn't go through");
      expect(email.html).toContain("spending allowance you approved");
      expect(email.html).toContain("Re-approve allowance");
    });

    it("classifies balance error and shows top up copy", () => {
      const email = subscriptionPaymentFailedEmail({
        creatorName: "coder",
        amount: 15,
        token: "USDC",
        intervalSecs: 2592000,
        manageUrl: "https://supportme.app/app/subscriptions",
        error: "insufficient funds to cover transfer",
      });

      expect(email.text).toContain("didn't have enough balance");
      expect(email.html).toContain("have enough balance");
      expect(email.html).toContain("Top up your wallet");
    });
  });

  describe("welcomeEmail", () => {
    it("renders welcome email with profile and dashboard links", () => {
      const email = welcomeEmail({
        username: "new_creator",
        profileUrl: "https://supportme.app/new_creator",
        dashboardUrl: "https://supportme.app/dashboard",
      });

      expect(email.subject).toContain("Welcome to SupportMe, @new_creator!");
      expect(email.html).toContain("https://supportme.app/new_creator");
      expect(email.html).toContain("Go to Creator Dashboard");
    });
  });

  describe("goalReachedEmail", () => {
    it("names the goal and its target", () => {
      const email = goalReachedEmail({
        goalTitle: "Buy a new laptop",
        targetAmount: 500,
        currency: "XLM",
        dashboardUrl: "https://supportme.app/app/dashboard",
      });

      expect(email.subject).toBe("You reached your goal: Buy a new laptop!");
      expect(email.html).toContain("500 XLM");
      expect(email.text).toContain("View dashboard: https://supportme.app/app/dashboard");
    });

    it("falls back to the target amount for an untitled goal and escapes the title", () => {
      expect(
        goalReachedEmail({ targetAmount: 100, currency: "USDC", dashboardUrl: "https://x" }).subject
      ).toBe("You reached your goal: 100 USDC goal!");
      expect(
        goalReachedEmail({ goalTitle: "<b>mic</b>", targetAmount: 1, currency: "XLM", dashboardUrl: "https://x" }).html
      ).not.toContain("<b>mic</b>");
    });
  });

  describe("helpers", () => {
    it("formats amounts cleanly without trailing zeros", () => {
      expect(formatAmount(10.5, "XLM")).toBe("10.5 XLM");
      expect(formatAmount(20.0, "USDC")).toBe("20 USDC");
    });

    it("describes intervals accurately", () => {
      expect(describeInterval(86400)).toBe("daily");
      expect(describeInterval(86400 * 7)).toBe("weekly");
      expect(describeInterval(86400 * 30)).toBe("monthly");
      expect(describeInterval(86400 * 365)).toBe("yearly");
    });

    it("classifies failures correctly", () => {
      expect(classifyFailure("fetch failed: ECONNREFUSED")).toBe("operational");
      expect(classifyFailure("allowance exceeded")).toBe("allowance");
      expect(classifyFailure("underfunded balance")).toBe("balance");
      expect(classifyFailure("subscription not active")).toBe("inactive");
      expect(classifyFailure("some random soroban error")).toBe("unknown");
    });
  });

  describe("network explorer URLs and lazy APP_URL (#780)", () => {
    const origStellar = process.env.STELLAR_NETWORK;
    const origNextPublic = process.env.NEXT_PUBLIC_STELLAR_NETWORK;
    const origAppUrl = process.env.APP_URL;

    afterEach(() => {
      if (origStellar === undefined) delete process.env.STELLAR_NETWORK;
      else process.env.STELLAR_NETWORK = origStellar;
      if (origNextPublic === undefined) delete process.env.NEXT_PUBLIC_STELLAR_NETWORK;
      else process.env.NEXT_PUBLIC_STELLAR_NETWORK = origNextPublic;
      if (origAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = origAppUrl;
    });

    it("uses STELLAR_NETWORK (mainnet -> public, futurenet -> futurenet, testnet -> testnet)", () => {
      delete process.env.NEXT_PUBLIC_STELLAR_NETWORK;

      process.env.STELLAR_NETWORK = "mainnet";
      expect(getExplorerUrl("abc123")).toBe("https://stellar.expert/explorer/public/tx/abc123");

      process.env.STELLAR_NETWORK = "futurenet";
      expect(getExplorerUrl("abc123")).toBe("https://stellar.expert/explorer/futurenet/tx/abc123");

      process.env.STELLAR_NETWORK = "testnet";
      expect(getExplorerUrl("abc123")).toBe("https://stellar.expert/explorer/testnet/tx/abc123");
    });

    it("reads APP_URL lazily at render time for footer links and CTAs", () => {
      process.env.APP_URL = "https://staging.example.org/";
      process.env.STELLAR_NETWORK = "mainnet";

      const confirmation = donationConfirmationEmail({
        creatorName: "alice",
        amount: 10,
        currency: "XLM",
        transactionHash: "txhash1",
      });
      expect(confirmation.html).toContain('href="https://staging.example.org"');
      expect(confirmation.html).toContain('href="https://staging.example.org/privacy"');
      expect(confirmation.html).toContain('href="https://staging.example.org/terms"');
      expect(confirmation.html).not.toContain("https://supportme.app");

      const customCta = donationConfirmationEmail({
        creatorName: "alice",
        amount: 10,
        currency: "XLM",
        supportAgainUrl: "https://staging.example.org/alice",
      });
      expect(customCta.html).toContain('href="https://staging.example.org/alice"');

      const receipt = donationReceiptEmail({
        creatorName: "alice",
        amount: 10,
        currency: "XLM",
        timestamp: new Date("2026-06-01T00:00:00Z"),
        transactionHash: "txhash2",
      });
      expect(receipt.html).toContain("https://stellar.expert/explorer/public/tx/txhash2");
      expect(receipt.html).toContain("https://staging.example.org/dashboard");
    });
  });
});
