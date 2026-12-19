import { connect, MqttClient } from "mqtt";
import { performance } from "node:perf_hooks";

// Broker endpoints and sensor topic: github.com/dahlb/blueair_api/blob/main/docs/mqtt.md
const brokers: Partial<Record<string, string>> = {
  "us-east-2": "a3tpdpjvxk6yog-ats.iot.us-east-2.amazonaws.com",
  "eu-west-1": "a3tpdpjvxk6yog-ats.iot.eu-west-1.amazonaws.com",
  "cn-north-1": "a2du5f95w7oz2a.ats.iot.cn-north-1.amazonaws.com.cn",
};
const authKeys = ["Name", "Signature", "Token"].map(
  (suffix) => `X-Amz-CustomAuthorizer-${suffix}`,
);

export const validHumidity = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 100;

export class HumidityFeed {
  private client?: MqttClient;
  private timer?: NodeJS.Timeout;
  private headers?: Record<string, string>;
  private subscriptions: string[] = [];
  private samples = new Map<string, { value: number; at: number }>();
  private closed = false;

  constructor(
    private readonly region: string,
    private readonly open = connect,
  ) {}

  setAuth(login: Record<string, unknown>): void {
    if (this.closed) {
      return;
    }
    this.disconnect();
    const headers = Object.fromEntries(
      authKeys.map((k) => [k, login[`ba_${k}`]]),
    );
    this.headers = Object.values(headers).every(
      (v) => typeof v === "string" && v,
    )
      ? (headers as Record<string, string>)
      : undefined;
  }

  watch(ids: string[]): void {
    const topics = ids
      .filter((id) => /^[\w-]+$/.test(id))
      .map((id) => `d/${id}/s/5s`)
      .sort();
    if (topics.join() !== this.subscriptions.join()) {
      this.disconnect();
      this.subscriptions = topics;
    }
    const broker = brokers[this.region];
    if (
      this.closed ||
      this.client ||
      !broker ||
      !this.headers ||
      !topics.length
    ) {
      return;
    }
    try {
      const client = this.open(`wss://${broker}/mqtt`, {
        connectTimeout: 10_000,
        reconnectPeriod: 30_000,
        reconnectOnConnackError: true,
        resubscribe: false,
        wsOptions: {
          headers: this.headers,
          rejectUnauthorized: true,
          followRedirects: false,
        },
      });
      this.client = client;
      const subscribe = () => {
        if (client.connected) {
          client.subscribe(topics);
        }
      };
      client.on("connect", subscribe);
      // Renew the device-side streaming TTL.
      this.timer = setInterval(subscribe, 60_000).unref();
      client.on("error", () => {}); // Keep REST working; do not log handshake details.
      client.on("message", (topic, payload, packet) => {
        if (
          this.client !== client ||
          packet.retain ||
          !topics.includes(topic)
        ) {
          return;
        }
        try {
          const sensors: unknown = JSON.parse(payload.toString());
          const reading =
            Array.isArray(sensors) &&
            sensors.find((s) => s?.n === "h" && validHumidity(s.v));
          if (reading) {
            this.samples.set(topic, {
              value: reading.v,
              at: performance.now(),
            });
          }
        } catch {
          // Ignore malformed sensor payloads.
        }
      });
    } catch {
      // A feed setup failure must not interrupt REST.
    }
  }

  read(id: string): number | undefined {
    const sample = this.samples.get(`d/${id}/s/5s`);
    return sample && performance.now() - sample.at < 120_000
      ? sample.value
      : undefined;
  }

  close(): void {
    this.closed = true;
    this.headers = undefined;
    this.disconnect();
  }

  private disconnect(): void {
    clearInterval(this.timer);
    const client = this.client;
    this.client = undefined;
    client?.end(true);
    this.samples.clear();
  }
}
