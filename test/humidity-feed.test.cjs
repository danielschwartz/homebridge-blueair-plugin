const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { test } = require("node:test");
const { HumidityFeed } = require("../dist/api/HumidityFeed");
const { default: BlueAirAwsApi } = require("../dist/api/BlueAirAwsApi");
const { BlueAirAccessory, BlueAirDevice } = require("../dist/accessory");
const { Region } = require("../dist/utils");

const auth = { name: "mock", signature: "mock-signature", token: "mock-token" };
const logger = { debug() {}, warn() {} };

function fakeMqtt() {
  const sessions = [];
  const open = (url, options) => {
    const client = Object.assign(new EventEmitter(), {
      connected: true,
      subscribed: [],
      subscribe(topics) {
        this.subscribed.push(...topics);
      },
      end() {
        this.connected = false;
      },
    });
    sessions.push({ client, url, options });
    return client;
  };
  return { open, sessions };
}

function publish(client, topic, payload, retain = false) {
  client.emit("message", topic, Buffer.from(JSON.stringify(payload)), {
    retain,
  });
}

test("accepts fresh humidity only from subscribed sensors; preserves real zero", (t) => {
  let now = 0;
  const { open, sessions } = fakeMqtt();
  const feed = new HumidityFeed("us-east-2", open, () => now);
  t.after(() => feed.close());
  feed.watch(["device-id"]);
  assert.equal(sessions.length, 0, "no MQTT without authorizer credentials");
  feed.setAuth(auth);
  feed.watch(["device-id", "+", "#"]);
  const { client, url, options } = sessions[0];
  assert.equal(new URL(url).protocol, "wss:");
  assert.equal(options.wsOptions.followRedirects, false);
  assert.equal(options.wsOptions.rejectUnauthorized, true);
  client.emit("connect");
  assert.deepEqual(client.subscribed, ["d/device-id/s/5s"]);
  const topic = "d/device-id/s/5s";
  client.emit("message", topic, Buffer.from("{"), { retain: false });
  publish(client, "d/wrong-id/s/5s", [{ n: "h", v: 40 }]);
  publish(client, topic, [{ n: "h", v: 40 }], true);
  publish(client, topic, [
    { n: "HumidityTarget", v: 55 },
    { n: "h", v: "47" },
  ]);
  publish(client, topic, [
    { n: "h", v: 101 },
    { n: "h", v: -1 },
  ]);
  assert.equal(feed.read("device-id"), undefined);
  publish(client, topic, [{ n: "h", v: 0 }]);
  assert.equal(feed.read("device-id"), 0);
  now += 120_000;
  assert.equal(feed.read("device-id"), undefined);
  feed.setAuth({ ...auth, token: "replacement-mock-token" });
  feed.watch(["device-id"]);
  assert.equal(sessions.length, 2);
  assert.equal(client.connected, false);
  publish(client, topic, [{ n: "h", v: 47 }]);
  assert.equal(
    feed.read("device-id"),
    undefined,
    "ignore a replaced client's events",
  );
});

test("an MQTT setup error does not produce a fake reading", (t) => {
  const feed = new HumidityFeed("us-east-2", () => {
    throw new Error("Mock connection setup failed");
  });
  t.after(() => feed.close());
  feed.setAuth(auth);
  assert.doesNotThrow(() => feed.watch(["device-id"]));
  assert.equal(feed.read("device-id"), undefined);
});

test("propagates MQTT humidity through REST polling to the HomeKit accessory read", async (t) => {
  let now = 0;
  const { open, sessions } = fakeMqtt();
  const api = new BlueAirAwsApi("", "", Region.US, logger);
  api.humidityFeed = new HumidityFeed("us-east-2", open, () => now);
  api.humidityFeed.setAuth(auth);
  t.after(() => api.close());
  api.checkTokenExpiration = async () => {};
  const target = 55;
  let restSensors;
  let lastRequest;
  api.apiCall = async (...args) => {
    lastRequest = args;
    return {
      deviceInfo: [
        {
          id: "humidifier",
          configuration: { di: { name: "Humidifier" } },
          states: [{ n: "autorh", v: target }],
          sensordata: restSensors,
        },
        {
          id: "purifier",
          configuration: { di: { name: "Purifier" } },
          states: [],
          sensordata: [],
        },
      ],
    };
  };
  const poll = () =>
    api.getDeviceStatus(
      "account",
      ["humidifier", "purifier"],
      new Set(["humidifier"]),
    );
  const [initial] = await poll();
  const device = new BlueAirDevice(initial);
  const accessory = Object.assign(Object.create(BlueAirAccessory.prototype), {
    device,
    configDev: {},
  });
  assert.throws(() => accessory.getCurrentRelativeHumidity(), /unavailable/);
  assert.equal(accessory.getTargetRelativeHumidity(), target);
  const { client } = sessions[0];
  client.emit("connect");
  assert.deepEqual(client.subscribed, ["d/humidifier/s/5s"]);

  const update = async () => {
    const [status] = await poll();
    const updated = once(device, "stateUpdated");
    device.emit("update", status);
    await updated;
  };
  publish(client, "d/humidifier/s/5s", [{ n: "h", v: 47 }]);
  await update();
  assert.equal(accessory.getCurrentRelativeHumidity(), 47);
  assert.equal(accessory.getTargetRelativeHumidity(), target);

  now += 120_000;
  restSensors = [{ n: "h", v: null }];
  await update();
  assert.throws(() => accessory.getCurrentRelativeHumidity(), /unavailable/);
  restSensors = [{ n: "h", v: 52 }];
  await update();
  assert.equal(accessory.getCurrentRelativeHumidity(), 52);
  assert.equal(
    client.connected,
    false,
    "valid REST humidity supersedes the feed",
  );

  await api.setDeviceStatus("humidifier", "autorh", 57);
  assert.deepEqual(lastRequest, [
    "/humidifier/a/autorh",
    { n: "autorh", v: 57 },
  ]);
});
