import { afterEach, expect, it, vi } from "vitest"
import { chat } from "./openrouter"

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock("./http", () => ({ httpFetch: fetchMock }))
const request = {
  apiKey: "secret",
  baseURL: "http://localhost:1234/v1",
  model: "test",
  messages: [{ role: "user" as const, content: "private prompt" }],
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it.each([
  ["stop", "stop"],
  ["length", "length"],
  [undefined, "missing"],
  ["confidential", "other"],
])("only reports a known finish reason (%s) in probe builds", async (reason, expected) => {
  vi.stubEnv("VITE_CHAT_PROBE", "1")
  const log = vi.spyOn(console, "info").mockImplementation(() => {})
  fetchMock.mockResolvedValueOnce(Response.json({
    choices: [{ message: { content: "private response" }, finish_reason: reason }],
  }))
  await expect(chat(request)).resolves.toMatchObject({ content: "private response" })
  expect(log.mock.calls).toEqual([["[chat-probe]", expected]])
})

it.each(["1", "0"])("preserves JSON failure and respects probe flag %s", async (flag) => {
  vi.stubEnv("VITE_CHAT_PROBE", flag)
  const log = vi.spyOn(console, "info").mockImplementation(() => {})
  fetchMock.mockResolvedValueOnce(new Response('{"choices":['))
  await expect(chat(request)).rejects.toThrow(SyntaxError)
  expect(log.mock.calls).toEqual(flag === "1" ? [["[chat-probe]", "json_error"]] : [])
})
