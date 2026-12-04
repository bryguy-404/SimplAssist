import { APIConnectionError, APIError } from "telnyx";
import { describe, expect, it } from "vitest";

import {
  describeProviderRejection,
  isDefiniteProviderRejection,
} from "./providerRejection";

function response(status: number, body: object | undefined = undefined) {
  return APIError.generate(status, body, undefined, new Headers());
}

describe("isDefiniteProviderRejection", () => {
  it.each([400, 401, 402, 403, 404, 405, 422, 429])(
    "treats HTTP %i as a refusal that created nothing",
    (status) => {
      expect(isDefiniteProviderRejection(response(status))).toBe(true);
    }
  );

  it.each([408, 409, 410, 425, 500, 502, 503, 504])(
    "treats HTTP %i as possibly created",
    (status) => {
      expect(isDefiniteProviderRejection(response(status))).toBe(false);
    }
  );

  it("treats transport failures and foreign errors as possibly created", () => {
    expect(
      isDefiniteProviderRejection(new APIConnectionError({ message: "reset" }))
    ).toBe(false);
    expect(isDefiniteProviderRejection(new Error("422"))).toBe(false);
    expect(isDefiniteProviderRejection({ status: 422 })).toBe(false);
    expect(isDefiniteProviderRejection(null)).toBe(false);
  });
});

describe("describeProviderRejection", () => {
  it("uses the provider's first detail, falling back to its title", () => {
    expect(
      describeProviderRejection(
        response(422, { errors: [{ title: "Invalid", detail: " Name is too long " }] })
      )
    ).toBe("HTTP 422: Name is too long");
    expect(
      describeProviderRejection(response(401, { errors: [{ title: "Unauthorized" }] }))
    ).toBe("HTTP 401: Unauthorized");
  });

  it("reports only the status when the body has no usable detail", () => {
    expect(describeProviderRejection(response(403))).toBe("HTTP 403");
    expect(describeProviderRejection(response(400, { errors: "nope" }))).toBe(
      "HTTP 400"
    );
  });

  it("caps an oversized provider message", () => {
    const summary = describeProviderRejection(
      response(422, { errors: [{ detail: "x".repeat(1_000) }] })
    );
    expect(summary).toHaveLength(300);
    expect(summary.endsWith("…")).toBe(true);
  });
});
