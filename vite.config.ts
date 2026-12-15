/// <reference types="vitest/config" />
import path from "node:path"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  // Tests live beside the code; agent scratch dirs (.skc) are not the app's.
  // Node 25+ ships its own localStorage, an empty stub without
  // --localstorage-file, and it shadows jsdom's; switch it off in the workers.
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    execArgv: ["--no-experimental-webstorage"],
  },
})
