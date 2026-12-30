const fs = require("fs") as typeof import("fs");
const http = require("http") as typeof import("http");
const https = require("https") as typeof import("https");
const childProcess = require("child_process") as typeof import("child_process");
const { pipeline } = require("stream/promises") as typeof import("stream/promises");
const { Readable } = require("stream") as typeof import("stream");

type RunCommandOptions = {
  captureOutput?: boolean;
  silent?: boolean;
};

type HttpHeaders = Record<string, string>;

export function logWarning(message: string): void {
  console.error(`[StepSecurity] Warning: ${message}`);
}

export function logError(message: string): void {
  console.error(`[StepSecurity] Error: ${message}`);
}

export function logInfo(message: string): void {
  console.log(`[StepSecurity] ${message}`);
}

export function logErrorAnnotation(title: string, message: string): void {
  console.log(`::error title=${title}::${message}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function httpGet(
  url: string | URL,
  headers: HttpHeaders = {},
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { timeout: 5000, headers }, (response) => {
      let data = "";

      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        data += chunk;
      });
      response.on("end", () => {
        resolve({ statusCode: response.statusCode || 0, body: data });
      });
    });

    request.on("timeout", () => {
      request.destroy(new Error("Request timeout"));
    });

    request.on("error", (error: Error) => {
      reject(error);
    });
  });
}

export type HttpRequestOptions = {
  method?: string;
  headers?: HttpHeaders;
  body?: string;
  timeoutMs?: number;
  maxBodyBytes?: number;
};

// One request over http or https, without redirects or retries. The Azure key
// requests carry credentials, so a redirect must never be followed.
export function httpRequest(
  url: string | URL,
  options: HttpRequestOptions = {},
): Promise<{ statusCode: number; body: string }> {
  const target = typeof url === "string" ? new URL(url) : url;
  const client = target.protocol === "http:" ? http : https;
  const maxBodyBytes = options.maxBodyBytes ?? 1 << 20;

  return new Promise((resolve, reject) => {
    const request = client.request(
      target,
      {
        method: options.method || "GET",
        timeout: options.timeoutMs ?? 5000,
        headers: options.headers || {},
      },
      (response) => {
        let data = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          if (data.length < maxBodyBytes) {
            data += chunk;
          }
        });
        response.on("end", () => {
          resolve({ statusCode: response.statusCode || 0, body: data });
        });
        response.on("error", reject);
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error("Request timeout"));
    });
    request.on("error", reject);
    if (options.body !== undefined) {
      request.write(options.body);
    }
    request.end();
  });
}

export async function getWithRetry(
  url: string | URL,
  headers: HttpHeaders = {},
): Promise<{ statusCode: number; body: string }> {
  let lastError: unknown = null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await httpGet(url, headers);
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await sleep(1000);
      }
    }
  }

  throw lastError;
}

export async function downloadFile(
  url: string,
  destinationPath: string,
  headers: HttpHeaders = {},
): Promise<boolean> {
  try {
    const response = await fetch(url, {
      headers,
      redirect: "follow",
    });

    if (!response.ok || !response.body) {
      logWarning(`Download failed for ${url}: status ${response.status}`);
      return false;
    }

    await pipeline(
      Readable.fromWeb(response.body as any),
      fs.createWriteStream(destinationPath),
    );

    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logWarning(`Download failed for ${url}: ${message}`);
    return false;
  }
}

export function findEchoCommand(): string {
  for (const echoPath of ["/usr/bin/echo", "/bin/echo"]) {
    try {
      fs.accessSync(echoPath, fs.constants.X_OK);
      return echoPath;
    } catch {
      // continue
    }
  }

  return "";
}

export function requireEchoCommand(): string {
  const echoCommand = findEchoCommand();
  if (!echoCommand) {
    logError("external echo binary not found");
    throw new Error("external echo binary not found");
  }

  return echoCommand;
}

export function runCommand(
  command: string,
  args: readonly string[],
  options: RunCommandOptions = {},
): ReturnType<typeof childProcess.spawnSync> {
  return childProcess.spawnSync(command, args, {
    stdio: options.captureOutput
      ? ["ignore", "pipe", "pipe"]
      : options.silent
        ? "ignore"
        : "inherit",
    encoding: options.captureOutput ? "utf8" : undefined,
  });
}

export function logCommandFailure(
  action: string,
  result: ReturnType<typeof childProcess.spawnSync> | null | undefined,
): void {
  if (!result || result.status === 0) {
    return;
  }

  const details = result.error
    ? result.error.message
    : `exit code ${result.status}`;
  logWarning(`${action} failed: ${details}`);
}

export async function waitForCondition(
  predicate: () => boolean,
  maxAttempts: number,
  intervalMs = 1000,
): Promise<{ matched: boolean; attempts: number }> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (predicate()) {
      return { matched: true, attempts: attempt };
    }

    await sleep(intervalMs);
  }

  return { matched: predicate(), attempts: maxAttempts };
}

export async function waitForFile(
  filePath: string,
  maxAttempts: number,
  intervalMs = 1000,
): Promise<boolean> {
  const { matched } = await waitForCondition(
    () => fs.existsSync(filePath),
    maxAttempts,
    intervalMs,
  );
  return matched;
}

export function handleFatalError(error: unknown): never {
  if (error instanceof Error) {
    const label = error.name || "Error";
    logError(`[${label}] ${error.message}`);
    if (error.stack) {
      console.error(error.stack);
    }
    if ("cause" in error && error.cause) {
      const cause =
        error.cause instanceof Error && error.cause.stack
          ? error.cause.stack
          : String(error.cause);
      logError(`Cause: ${cause}`);
    }
  } else {
    logError(String(error));
  }

  process.exit(0);
}

export function terminateRunnerWorker(): void {
  sleepSync(7000); // wait for 7 seconds

  const result =
    process.platform === "win32"
      ? runCommand(
          "taskkill.exe",
          ["/F", "/IM", "Runner.Worker.exe", "/T"],
          { silent: true },
        )
      : runCommand("pkill", ["-f", "Runner.Worker"], { silent: true });

  logCommandFailure("RunnerWorker action=terminate", result);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
