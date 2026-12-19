import { connect, MqttClient } from "mqtt";
import { performance } from "node:perf_hooks";

// Blueair's AWS IoT broker and sensor topic protocol:
// https://github.com/dahlb/blueair_api/blob/main/docs/mqtt.md
const BROKERS: Partial<Record<string, string>> = {
  "us-east-2": "a3tpdpjvxk6yog-ats.iot.us-east-2.amazonaws.com",
  "eu-west-1": "a3tpdpjvxk6yog-ats.iot.eu-west-1.amazonaws.com",
  "cn-north-1": "a2du5f95w7oz2a.ats.iot.cn-north-1.amazonaws.com.cn",
};
const SAMPLE_TTL_MS = 120_000;
const RESUBSCRIBE_MS = 60_000;
const DEVICE_ID = /^[a-zA-Z0-9_-]+$/;

export type HumidityFeedAuth = {
  name: string;
  signature: string;
  token: string;
};

export function isHumidity(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

export class HumidityFeed {
  private client?: MqttClient;
  private auth?: HumidityFeedAuth;
  private timer?: NodeJS.Timeout;
  private topics = new Map<string, string>();
  private samples = new Map<string, { value: number; receivedAt: number }>();

  constructor(
    private readonly awsRegion: string,
    private readonly open = connect,
    private readonly now = () => performance.now(),
  ) {}

  // Login rotation changes the handshake headers; close old sessions before use.
  setAuth(auth?: HumidityFeedAuth): void {
    this.disconnect();
    this.auth = auth;
  }

  watch(deviceIds: string[]): void {
    const wanted = new Map(
      deviceIds
        .filter((id) => DEVICE_ID.test(id))
        .map((id) => [`d/${id}/s/5s`, id]),
    );
    if (
      wanted.size !== this.topics.size ||
      [...wanted.keys()].some((topic) => !this.topics.has(topic))
    ) {
      for (const [topic, id] of this.topics) {
        if (!wanted.has(topic)) {
          this.samples.delete(id);
        }
      }
      this.disconnect();
      this.topics = wanted;
    }
    const broker = BROKERS[this.awsRegion];
    const auth = this.auth;
    if (this.client || !broker || !auth || !wanted.size) {
      return;
    }
    let client: MqttClient;
    try {
      client = this.open(`wss://${broker}/mqtt`, {
        connectTimeout: 10_000,
        reconnectPeriod: 30_000,
        reconnectOnConnackError: true,
        resubscribe: false,
        wsOptions: {
          followRedirects: false,
          rejectUnauthorized: true,
          headers: {
            "X-Amz-CustomAuthorizer-Name": auth.name,
            "X-Amz-CustomAuthorizer-Signature": auth.signature,
            "X-Amz-CustomAuthorizer-Token": auth.token,
          },
        },
      });
    } catch {
      // A synchronous MQTT setup error must not block REST status.
      return;
    }
    this.client = client;
    const subscribe = () => {
      if (this.client === client && client.connected) {
        client.subscribe([...this.topics.keys()], { qos: 0 });
      }
    };
    client.on("connect", subscribe);
    // Subscribing again keeps the device's real-time stream from expiring.
    this.timer = setInterval(subscribe, RESUBSCRIBE_MS);
    this.timer.unref();
    // A feed failure must not interrupt REST status or device controls. Do not
    // log MQTT errors or handshake details because they can include credentials.
    client.on("error", () => {});
    client.on("message", (topic, payload, packet) => {
      const id = this.topics.get(topic);
      if (this.client !== client || !id || packet.retain) {
        return;
      }
      try {
        const sensors: unknown = JSON.parse(payload.toString());
        if (!Array.isArray(sensors)) {
          return;
        }
        for (const sensor of sensors) {
          if (sensor?.n === "h" && isHumidity(sensor.v)) {
            this.samples.set(id, { value: sensor.v, receivedAt: this.now() });
            return;
          }
        }
      } catch {
        // A malformed payload is not a humidity reading.
      }
    });
  }

  read(deviceId: string): number | undefined {
    const sample = this.samples.get(deviceId);
    if (sample && this.now() - sample.receivedAt < SAMPLE_TTL_MS) {
      return sample.value;
    }
  }

  close(): void {
    this.disconnect();
    this.auth = undefined;
    this.topics.clear();
    this.samples.clear();
  }

  private disconnect(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const client = this.client;
    this.client = undefined;
    client?.end(true);
  }
}
