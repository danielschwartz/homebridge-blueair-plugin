const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const Api = require("../dist/api/BlueAirAwsApi").default;
const { HumidityFeed } = require("../dist/api/HumidityFeed");
const { Region } = require("../dist/utils");

test("supplies missing humidifier humidity without changing target or REST readings", async (t) => {
  const client = Object.assign(new EventEmitter(), {
    connected: true,
    end() {},
  });
  client.subscribe = (topics) =>
    assert.deepEqual(topics, ["d/humidifier/s/5s"]);
  const feed = new HumidityFeed("us-east-2", () => client);
  const api = new Api("", "", Region.US, { debug() {}, warn() {} }, true);
  api.humidityFeed = feed;
  t.after(() => api.close());
  feed.setAuth(
    Object.fromEntries(
      ["Name", "Signature", "Token"].map((part) => [
        `ba_X-Amz-CustomAuthorizer-${part}`,
        "mock",
      ]),
    ),
  );
  api.checkTokenExpiration = async () => {};
  let sensors = [];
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
  assert.equal((await poll())[0].sensorData.humidity, undefined);
  client.emit("connect");
  for (const [id, value, retain] of [
    ["purifier", 20, false],
    ["humidifier", 30, true],
    ["humidifier", 101, false],
    ["humidifier", 47, false],
  ]) {
    client.emit(
      "message",
      `d/${id}/s/5s`,
      Buffer.from(JSON.stringify([{ n: "h", v: value }])),
      { retain },
    );
  }
  const [humidifier, purifier] = await poll();
  assert.equal(humidifier.sensorData.humidity, 47);
  assert.equal(humidifier.state.HumidityTarget, 55);
  assert.equal(purifier.sensorData.humidity, undefined);
  sensors = [{ n: "h", v: 52 }];
  assert.equal((await poll())[0].sensorData.humidity, 52);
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
