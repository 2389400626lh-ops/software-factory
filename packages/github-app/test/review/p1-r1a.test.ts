import { expect, it } from "vitest";
import { exchangeManifestCode, secret } from "../../src/index.ts";

it.skip("APP-01: conversion errors keep a single-use code out of the returned diagnosis", async () => {
  const code = "test-token-r1a-conversion";
  const result = await exchangeManifestCode(secret(code), {
    host: {
      apiBaseUrl: "https://forge.example.test/api/v3",
      webBaseUrl: "https://forge.example.test",
    },
    fetch: async () =>
      Response.json({ message: `Unknown conversion code ${code}` }, { status: 404 }),
  });
  if (result.ok) throw new Error("expected a conversion error");
  expect(result.error.status).toBe(404);
  expect(result.error.message.includes(code)).toBe(false);
});
