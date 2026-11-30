import { expect, it } from "vitest";
import { signV4 } from "../src/sigv4.ts";
import { credentials } from "./fixture.ts";

// Offline reference signatures from botocore S3SigV4Auth (AWS CLI 2.25.1).
it("matches the reference signatures for all four S3 verbs", async () => {
  const signatures = {
    PUT: "4307e0fd21bcd767d2bb3b7d187aaa5ea65053594a924b652ec55501c0320ee5",
    GET: "743e5578836a6cfcbc59254e6327412f84faed3892f8ed7722c1046942edc48f",
    HEAD: "a96b89cf3491a21abd95cbf341ab36f310a38fcf661451fd955cb5b0160188eb",
    DELETE: "f67bbce4e836c2619631ccd212462983faca862670e358afb941db418725c84d",
  };
  for (const [method, signature] of Object.entries(signatures)) {
    const headers = signV4({
      method,
      url: new URL("https://s3.us-west-2.amazonaws.com/test-bucket/a%20b"),
      payload: method === "PUT" ? "evidence" : "",
      credentials: await credentials(),
      region: "us-west-2",
      service: "s3",
      now: new Date("2025-02-03T04:05:06Z"),
    });
    expect(headers.get("authorization")?.split("Signature=")[1]).toBe(signature);
  }
});
