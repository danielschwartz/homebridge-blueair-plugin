import { Logger } from "homebridge";
import { Region } from "../utils";
import GigyaApi from "./GigyaApi";
import {
  BLUEAIR_API_TIMEOUT,
  BlueAirDeviceStatusResponse,
  LOGIN_EXPIRATION,
  getAwsConfig,
} from "./Consts";
import { Mutex } from "async-mutex";
import { HumidityFeed, HumidityFeedAuth, isHumidity } from "./HumidityFeed";

export type BlueAirDeviceDiscovery = {
  mac: string;
  "mcu-firmware": string;
  name: string;
  type: string;
  "user-type": string;
  uuid: string;
  "wifi-firmware": string;
};

export type FullBlueAirDeviceState = BlueAirDeviceState &
  BlueAirDeviceSensorData;

export type BlueAirDeviceState = {
  cfv?: string;
  germshield?: boolean;
  gsnm?: boolean;
  standby?: boolean;
  fanspeed?: number;
  childlock?: boolean;
  nightmode?: boolean;
  mfv?: string;
  automode?: boolean;
  ofv?: string;
  brightness?: number;
  safetyswitch?: boolean;
  filterusage?: number;
  disinfection?: boolean;
  disinftime?: number;
  // Humidifier specific
  wlevel?: number; // Water level (0-100)
  autorh?: number; // Auto target relative humidity
  wickusage?: number; // Wick filter usage
  nlbrightness?: number; // Night light brightness
  [key: string]: string | number | boolean | undefined;
};

export type BlueAirDeviceSensorData = {
  fanspeed?: number;
  hcho?: number;
  humidity?: number;
  pm1?: number;
  pm10?: number;
  pm2_5?: number;
  temperature?: number;
  voc?: number;
  co2?: number;
  no2?: number;
  o3?: number;
  noxDensity?: number;
  [key: string]: string | number | boolean | undefined;
};

export type BlueAirDeviceStatus = {
  id: string;
  name: string;
  state: BlueAirDeviceState;
  sensorData: BlueAirDeviceSensorData;
};

type BlueAirSetStateBody = {
  n: string;
  v?: number;
  vb?: boolean;
};

export const BlueAirDeviceSensorDataMap: Record<
  string,
  keyof BlueAirDeviceSensorData
> = {
  fsp0: "fanspeed",
  hcho: "hcho",
  h: "humidity",
  pm1: "pm1",
  pm10: "pm10",
  pm2_5: "pm2_5",
  t: "temperature",
  tVOC: "voc",
  co2: "co2",
  no2: "no2",
  o3: "o3",
  nox: "noxDensity",
};

// Device type constants based on API response
export const DEVICE_TYPES = {
  PURIFIER: "purifier",
  HUMIDIFIER: "humidifier",
  HEALTH_PROTECT: "healthprotect",
  DUST_MAGNET: "dustmagnet",
} as const;

export default class BlueAirAwsApi {
  private readonly gigyaApi: GigyaApi;

  private last_login: number;

  private mutex: Mutex;

  private accessToken: string;
  private blueAirApiUrl: string;
  private readonly humidityFeed: HumidityFeed;
  private closed = false;

  constructor(
    username: string,
    password: string,
    region: Region,
    private readonly logger: Logger,
  ) {
    const config = getAwsConfig(region);
    this.blueAirApiUrl = `https://${config.restApiId}.execute-api.${config.awsRegion}.amazonaws.com/prod/c`;

    this.mutex = new Mutex();
    this.humidityFeed = new HumidityFeed(config.awsRegion);

    this.logger
      .debug(`Creating BlueAir API instance with config: ${JSON.stringify(config)} and username: ${username}\
    and region: ${region}`);

    this.gigyaApi = new GigyaApi(username, password, region, logger);

    this.last_login = 0;
    this.accessToken = "";
  }

  async login(): Promise<void> {
    this.logger.debug("Logging in...");

    const { token, secret } = await this.gigyaApi.getGigyaSession();
    const { jwt } = await this.gigyaApi.getGigyaJWT(token, secret);
    const { accessToken, humidityFeedAuth } = await this.getAwsAccessToken(jwt);
    if (!this.closed) {
      this.humidityFeed.setAuth(humidityFeedAuth);
    }

    this.last_login = Date.now();
    this.accessToken = accessToken;

    this.logger.debug("Logged in");
  }

  close(): void {
    this.closed = true;
    this.humidityFeed.close();
  }

  async checkTokenExpiration(): Promise<void> {
    if (LOGIN_EXPIRATION < Date.now() - this.last_login) {
      this.logger.debug("Token expired, logging in again");
      return await this.login();
    }
    return;
  }

  async getDevices(): Promise<BlueAirDeviceDiscovery[]> {
    await this.checkTokenExpiration();

    this.logger.debug("Getting devices...");

    const response = await this.apiCall(
      "/registered-devices",
      undefined,
      "GET",
    );

    if (!response.devices) {
      throw new Error("getDevices error: no devices in response");
    }

    const devices = response.devices as BlueAirDeviceDiscovery[];
    this.logger.debug(
      `Device discovery response: ${JSON.stringify(devices.map((d) => ({ name: d.name, type: d.type, uuid: d.uuid })))}`,
    );
    return devices;
  }

  async getDeviceStatus(
    accountUuid: string,
    uuids: string[],
    humidifierIds: ReadonlySet<string> = new Set(),
  ): Promise<BlueAirDeviceStatus[]> {
    await this.checkTokenExpiration();

    const body = {
      deviceconfigquery: uuids.map((uuid) => ({
        id: uuid,
        r: { r: ["sensors"] },
      })),
      includestates: true,
      eventsubscription: {
        include: uuids.map((uuid) => ({ filter: { o: `= ${uuid}` } })),
      },
    };
    const data = await this.apiCall<BlueAirDeviceStatusResponse>(
      `/${accountUuid}/r/initial`,
      body,
    );

    if (!data.deviceInfo) {
      throw new Error("getDeviceStatus error: no deviceInfo in response");
    }

    const deviceStatuses: BlueAirDeviceStatus[] = data.deviceInfo.map(
      (device) => {
        const deviceName = device.configuration.di.name;

        // Map sensor data using lookup table
        const sensorData: BlueAirDeviceSensorData = {};
        for (const sensor of device.sensordata ?? []) {
          const key = BlueAirDeviceSensorDataMap[sensor.n];
          if (key === "humidity") {
            if (isHumidity(sensor.v)) {
              sensorData.humidity = sensor.v;
            }
          } else if (key) {
            sensorData[key] = sensor.v;
          } else {
            this.logger.debug(
              `[${deviceName}] Unmapped sensor: ${sensor.n} = ${sensor.v}`,
            );
          }
        }

        // Parse device states - value can be numeric (v) or boolean (vb)
        const state: BlueAirDeviceState = {};
        for (const s of device.states) {
          const value = s.v ?? s.vb;
          if (value !== undefined) {
            state[s.n] = value;
          } else {
            this.logger.warn(
              `getDeviceStatus: unknown state ${JSON.stringify(s)}`,
            );
          }
        }

        // Log all available attributes for debugging - use info level for visibility
        // this.logger.info(
        //   `[${device.configuration.di.name}] Available state keys: ${Object.keys(state).join(", ")}`,
        // );
        // this.logger.info(
        //   `[${device.configuration.di.name}] Device state: ${JSON.stringify(state)}`,
        // );
        // this.logger.debug(
        //   `[${device.configuration.di.name}] Sensor data: ${JSON.stringify(sensorData)}`,
        // );

        return {
          id: device.id,
          name: device.configuration.di.name,
          sensorData,
          state,
        };
      },
    );

    const fallbackDevices = deviceStatuses.filter(
      ({ id, sensorData }) =>
        humidifierIds.has(id) && sensorData.humidity === undefined,
    );
    if (!this.closed) {
      this.humidityFeed.watch(fallbackDevices.map(({ id }) => id));
    }
    for (const { id, sensorData } of fallbackDevices) {
      // Include an explicit undefined so the accessory drops an expired sample.
      sensorData.humidity = this.humidityFeed.read(id);
    }
    return deviceStatuses;
  }

  async setDeviceStatus(
    uuid: string,
    state: string,
    value: number | boolean,
  ): Promise<void> {
    await this.checkTokenExpiration();

    this.logger.debug(`setDeviceStatus: ${uuid} ${state} ${value}`);

    const body: BlueAirSetStateBody = {
      n: state,
    };

    if (typeof value === "number") {
      body.v = value;
    } else if (typeof value === "boolean") {
      body.vb = value;
    } else {
      throw new Error(`setDeviceStatus: unknown value type ${typeof value}`);
    }

    const response = await this.apiCall(`/${uuid}/a/${state}`, body);
    this.logger.debug(`setDeviceStatus response: ${JSON.stringify(response)}`);
  }

  private async getAwsAccessToken(
    jwt: string,
  ): Promise<{ accessToken: string; humidityFeedAuth?: HumidityFeedAuth }> {
    this.logger.debug("Getting AWS access token...");

    const response = await this.apiCall("/login", undefined, "POST", {
      Authorization: `Bearer ${jwt}`,
      idtoken: jwt,
    });

    if (!response.access_token) {
      throw new Error("AWS login returned no access token");
    }

    const {
      "ba_X-Amz-CustomAuthorizer-Name": name,
      "ba_X-Amz-CustomAuthorizer-Signature": signature,
      "ba_X-Amz-CustomAuthorizer-Token": token,
    } = response;
    this.logger.debug("AWS access token received");
    return {
      accessToken: response.access_token,
      humidityFeedAuth:
        typeof name === "string" &&
        name &&
        typeof signature === "string" &&
        signature &&
        typeof token === "string" &&
        token
          ? { name, signature, token }
          : undefined,
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async apiCall<T = any>(
    url: string,
    data?: string | object,
    method = "POST",
    headers?: object,
    retries = 3,
    initialRetry = 3,
  ): Promise<T> {
    const release = await this.mutex.acquire();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), BLUEAIR_API_TIMEOUT);
    try {
      const response = await fetch(`${this.blueAirApiUrl}${url}`, {
        method: method,
        headers: {
          Accept: "*/*",
          Connection: "keep-alive",
          "Accept-Encoding": "gzip, deflate, br",
          Authorization: `Bearer ${this.accessToken}`,
          idtoken: this.accessToken,
          ...headers,
        },
        body: JSON.stringify(data),
        signal: controller.signal,
      });
      const json = await response.json();
      if (response.status !== 200) {
        // Login responses can contain credentials, even on a failed response.
        const details =
          url === "/login" ? "AWS login failed" : JSON.stringify(json);
        // Check if this is a rate limit error (status 229)
        if (response.status === 229) {
          throw new Error(
            `RATE_LIMIT:API rate limit exceeded (status ${response.status}): ${details}`,
          );
        }
        throw new Error(
          `API call error with status ${response.status}: ${response.statusText}, ${details}`,
        );
      }
      return json as T;
    } catch (error) {
      const isRateLimit =
        error instanceof Error && error.message.startsWith("RATE_LIMIT:");
      const isTimeout = error instanceof Error && error.name === "AbortError";
      const attemptsMade = initialRetry - retries;

      // Retry if attempts remaining and not a rate limit error
      if (retries > 0 && !isRateLimit) {
        const retryDelay = (attemptsMade + 1) * 1000; // Exponential backoff
        this.logger.debug(`Retrying API call in ${retryDelay}ms...`);
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
        return this.apiCall(
          url,
          data,
          method,
          headers,
          retries - 1,
          initialRetry,
        );
      }

      // Build appropriate error message
      const errorMessage = isTimeout
        ? `API call failed after ${attemptsMade} retries with timeout.`
        : isRateLimit
          ? (error as Error).message.replace("RATE_LIMIT:", "")
          : `API call failed after ${attemptsMade} retries with error: ${error}`;

      throw new Error(errorMessage);
    } finally {
      clearTimeout(timeout);
      release();
    }
  }
}
