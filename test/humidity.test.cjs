const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { createServer } = require("node:http");
const { performance } = require("node:perf_hooks");
const { connect } = require("mqtt");
const { test } = require("node:test");
const Api = require("../dist/api/BlueAirAwsApi").default;
const { Region } = require("../dist/utils");

const login = Object.fromEntries(
  ["Name", "Signature", "Token"].map((part) => [
    `ba_X-Amz-CustomAuthorizer-${part}`,
    "mock",
  ]),
);

function sample(client, id, value, retain = false) {
  client.emit(
    "message",
    `d/${id}/s/5s`,
    Buffer.from(JSON.stringify([{ n: "h", v: value }])),
    { retain },
  );
}

function mockClient() {
  return Object.assign(new EventEmitter(), {
    connected: true,
    subscribe() {},
    end() {
      this.emit("close");
    },
  });
}

function setup(t, open) {
  const warnings = [];
  const logger = { debug() {}, warn: (...args) => warnings.push(args) };
  const api = new Api("", "", Region.US, logger, true);
  const feed = api.humidityFeed;
  t.mock.method(feed, "open", open);
  t.after(() => api.close());
  feed.setAuth(login);
  api.checkTokenExpiration = async () => {};
  const sensors = [];
  api.apiCall = async () => ({
    deviceInfo: [
      {
        id: "humidifier",
        configuration: { di: { name: "Living Room" } },
        states: [{ n: "HumidityTarget", v: 55 }],
        sensordata: sensors,
      },
      {
        id: "purifier",
        configuration: { di: { name: "Other" } },
        states: [],
        sensordata: [],
      },
    ],
  });
  const poll = () => api.getDeviceStatus("account", ["humidifier", "purifier"]);
  return { feed, poll, sensors, warnings };
}

test("supplies missing humidifier humidity without changing target or REST readings", async (t) => {
  const client = mockClient();
  client.subscribe = (topics) =>
    assert.deepEqual(topics, ["d/humidifier/s/5s"]);
  const { poll, sensors } = setup(t, () => client);
  assert.equal((await poll())[0].sensorData.humidity, undefined);
  client.emit("connect");
  for (const [id, value, retain] of [
    ["purifier", 20, false],
    ["humidifier", 30, true],
    ["humidifier", 101, false],
    ["humidifier", 47, false],
  ]) {
    sample(client, id, value, retain);
  }
  const [humidifier, purifier] = await poll();
  assert.equal(humidifier.sensorData.humidity, 47);
  assert.equal(humidifier.state.HumidityTarget, 55);
  assert.equal(purifier.sensorData.humidity, undefined);
  sensors.push({ n: "h", v: 52 });
  assert.equal((await poll())[0].sensorData.humidity, 52);
});

const warning = ["MQTT humidity feed unavailable. REST polling continues."];

test(
  "a rejected WebSocket upgrade warns once and REST still works",
  { timeout: 5000 },
  async (t) => {
    const server = createServer();
    let rejected = false;
    server.on("upgrade", (_, socket) => {
      rejected = true;
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    });
    server.listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");

    let closed;
    const { poll, sensors, warnings } = setup(t, (_, options) => {
      const url = `ws://127.0.0.1:${server.address().port}/mqtt?token=private`;
      const client = connect(url, { ...options, reconnectPeriod: 0 });
      closed = new Promise((resolve) => client.once("close", resolve));
      return client;
    });
    assert.equal((await poll())[0].state.HumidityTarget, 55);
    await closed;
    assert.equal(rejected, true);
    assert.deepEqual(warnings, [warning]);
    sensors.push({ n: "h", v: 49 });
    assert.equal((await poll())[0].sensorData.humidity, 49);
  },
);

test("setup and client failures warn once until a successful connection", async (t) => {
  const client = mockClient();
  const error = new Error("wss://example.invalid/?token=private");
  let fail = true;
  const { poll, warnings, feed } = setup(t, () => {
    if (fail) throw error;
    return client;
  });
  assert.equal((await poll())[0].state.HumidityTarget, 55);
  await poll();
  assert.deepEqual(warnings, [warning]);
  fail = false;
  await poll();
  client.emit("close");
  assert.deepEqual(warnings, [warning]);
  client.emit("connect");
  client.emit("error", error);
  client.emit("close");
  assert.deepEqual(warnings, [warning, warning]);
  client.emit("connect");
  feed.close();
  assert.equal(warnings.length, 2);
});

test("removing and re-adding one device preserves only the other sample", (t) => {
  let client;
  const { feed, warnings } = setup(t, () => {
    client = mockClient();
    return client;
  });
  feed.watch(["a", "b"]);
  const old = client;
  sample(old, "a", 40);
  sample(old, "b", 50);
  feed.watch(["a"]);
  assert.equal(feed.read("a"), 40);
  assert.equal(feed.read("b"), undefined);
  feed.watch(["a", "b"]);
  sample(old, "a", 90);
  sample(old, "b", 91);
  assert.equal(feed.read("a"), 40);
  assert.equal(feed.read("b"), undefined);
  sample(client, "b", 51);
  assert.equal(feed.read("b"), 51);
  feed.close();
  sample(client, "a", 92);
  assert.equal(feed.read("a"), undefined);
  assert.equal(feed.read("b"), undefined);
  assert.deepEqual(warnings, []);
});

test("reauthentication keeps the original 120-second sample deadline", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const first = mockClient();
  const next = mockClient();
  const clients = [first, next];
  const { feed, warnings } = setup(t, () => clients.shift());
  feed.watch(["a"]);
  sample(first, "a", 45);
  now = 119_999;
  feed.setAuth({ ...login, "ba_X-Amz-CustomAuthorizer-Token": "renewed" });
  feed.watch(["a"]);
  sample(first, "a", 91);
  assert.equal(feed.read("a"), 45);
  now = 120_000;
  assert.equal(feed.read("a"), undefined);
  sample(next, "a", 46);
  assert.equal(feed.read("a"), 46);
  assert.deepEqual(warnings, []);
});

test("reports unavailable humidity only for a humidifier with a missing sample", () => {
  const hap = require("hap-nodejs");
  const { BlueAirAccessory } = require("../dist/accessory");
  const C = hap.Characteristic.CurrentRelativeHumidity;
  const current = new C();
  const accessory = Object.assign(Object.create(BlueAirAccessory.prototype), {
    deviceType: "humidifier",
    device: { sensorData: { humidity: 47 } },
    platform: { api: { hap }, Characteristic: hap.Characteristic },
    service: { getCharacteristic: () => current },
    optionalServices: new Map(),
  });
  accessory.updateCurrentHumidity();
  assert.equal(current.value, 47);
  accessory.device.sensorData.humidity = undefined;
  accessory.updateCurrentHumidity();
  assert.equal(current.statusCode, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.throws(
    () => accessory.getCurrentRelativeHumidity(),
    { hapStatus: hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE },
  );
  accessory.device.sensorData.humidity = 0;
  accessory.updateCurrentHumidity();
  assert.equal(current.statusCode, hap.HAPStatus.SUCCESS);
  assert.equal(accessory.getCurrentRelativeHumidity(), 0);
  accessory.deviceType = "air-purifier";
  accessory.device.sensorData.humidity = undefined;
  assert.equal(accessory.getCurrentRelativeHumidity(), 0);
});
