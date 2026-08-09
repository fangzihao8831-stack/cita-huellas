const AUTOFICATIONS_API_URL = "https://autofications.com/V2/API.php";

export type AutoFicationsFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface AutoFicationsClientOptions {
  readonly username: string;
  readonly apiKey: string;
  readonly fetch?: AutoFicationsFetch;
  readonly requestTimeoutMs?: number;
}

export interface AutoFicationsNumber {
  readonly providerNumber: string;
  readonly contactNumber: string;
}

export interface AutoFicationsActivation {
  readonly country: string;
  readonly website: string;
  readonly providerNumber: string;
}

export class AutoFicationsClient {
  readonly #username: string;
  readonly #apiKey: string;
  readonly #fetch: AutoFicationsFetch;
  readonly #requestTimeoutMs: number;

  public constructor(options: AutoFicationsClientOptions) {
    this.#username = requiredSecret(options.username, "AUTOFICATIONS_USERNAME");
    this.#apiKey = requiredSecret(options.apiKey, "AUTOFICATIONS_API_KEY");
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#requestTimeoutMs = positiveInteger(
      options.requestTimeoutMs ?? 10_000,
      "AUTOFICATIONS_REQUEST_TIMEOUT_MS",
    );
  }

  public async balance(): Promise<number> {
    const response = await this.#request("balance");
    const balance = Number(response);
    if (!Number.isFinite(balance) || balance < 0) {
      throw new Error("AUTOFICATIONS_RESPONSE_INVALID");
    }
    return balance;
  }

  public async generateNumber(input: {
    readonly country: string;
    readonly website: string;
  }): Promise<AutoFicationsNumber> {
    const country = requiredIdentifier(input.country, "COUNTRY");
    const website = requiredIdentifier(input.website, "WEBSITE");
    const providerNumber = await this.#request("generate", { country, website });
    if (!/^\d{8,15}$/.test(providerNumber)) {
      throw new Error(`AUTOFICATIONS_${apiError(providerNumber)}`);
    }
    const contactNumber = country === "ES" && /^34\d{9}$/.test(providerNumber)
      ? providerNumber.slice(2)
      : providerNumber;
    return { providerNumber, contactNumber };
  }

  public async readSms(input: AutoFicationsActivation): Promise<string | null> {
    const country = requiredIdentifier(input.country, "COUNTRY");
    const website = requiredIdentifier(input.website, "WEBSITE");
    const providerNumber = requiredPhoneNumber(input.providerNumber);
    const response = await this.#request("read", {
      country,
      website,
      phone_number: providerNumber,
    });
    if (response === "" || response.toLocaleLowerCase("en") === "not_received") {
      return null;
    }
    if (/^(?:request_limited|number_error|website_error|balance_error)$/i.test(response)) {
      throw new Error(`AUTOFICATIONS_${apiError(response)}`);
    }
    return response;
  }

  public async blacklistNumber(input: AutoFicationsActivation): Promise<void> {
    const response = await this.#request("blacklist", {
      country: requiredIdentifier(input.country, "COUNTRY"),
      website: requiredIdentifier(input.website, "WEBSITE"),
      phone_number: requiredPhoneNumber(input.providerNumber),
    });
    if (response.toLocaleLowerCase("en") !== "success") {
      throw new Error(`AUTOFICATIONS_${apiError(response)}`);
    }
  }

  async #request(
    action: string,
    parameters: Readonly<Record<string, string>> = {},
  ): Promise<string> {
    const url = new URL(AUTOFICATIONS_API_URL);
    url.searchParams.set("action", action);
    url.searchParams.set("username", this.#username);
    url.searchParams.set("key", this.#apiKey);
    for (const [name, value] of Object.entries(parameters)) {
      url.searchParams.set(name, value);
    }
    let response: Response;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      response = await this.#fetch(url, {
        method: "GET",
        signal: controller.signal,
      });
    } catch {
      throw new Error("AUTOFICATIONS_NETWORK_ERROR");
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) throw new Error("AUTOFICATIONS_HTTP_ERROR");
    return (await response.text()).trim();
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`INVALID_${name}`);
  return value;
}

function requiredSecret(value: string, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name}_REQUIRED`);
  }
  return value.trim();
}

function requiredIdentifier(value: string, name: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(`AUTOFICATIONS_${name}_INVALID`);
  }
  return value;
}

function requiredPhoneNumber(value: string): string {
  if (typeof value !== "string" || !/^\d{8,15}$/.test(value)) {
    throw new Error("AUTOFICATIONS_PHONE_NUMBER_INVALID");
  }
  return value;
}

function apiError(response: string): string {
  const normalized = response.trim().toLocaleUpperCase("en")
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized === "" ? "RESPONSE_INVALID" : normalized;
}
