export interface ThirdPartyLicense {
  name: string;
  role: string;
  license: string;
  url: string;
}

export const THIRD_PARTY_LICENSES: ThirdPartyLicense[] = [
  {
    name: "claude-acp (Rust port of @agentclientprotocol/claude-agent-acp)",
    role: "Claude Rich Chat adapter, shipped beside vst",
    license: "Apache-2.0",
    url: "https://github.com/agentclientprotocol/claude-agent-acp",
  },
  {
    name: "codex-acp (Rust port of @agentclientprotocol/codex-acp)",
    role: "Codex Rich Chat adapter, shipped beside vst",
    license: "Apache-2.0",
    url: "https://github.com/agentclientprotocol/codex-acp",
  },
  {
    name: "vst-tsnet (Tailscale tsnet)",
    role: "Gives the MCP server its own Tailscale address, shipped beside vst",
    license: "BSD-3-Clause",
    url: "https://github.com/tailscale/tailscale",
  },
  {
    name: "Geist",
    role: "UI typeface, self-hosted via @fontsource/geist",
    license: "OFL-1.1",
    url: "https://github.com/vercel/geist-font",
  },
  {
    name: "Geist Mono",
    role: "Monospace typeface, self-hosted via @fontsource/geist-mono",
    license: "OFL-1.1",
    url: "https://github.com/vercel/geist-font",
  },
  {
    name: "JetBrains Mono",
    role: "Monospace typeface, self-hosted via @fontsource/jetbrains-mono",
    license: "OFL-1.1",
    url: "https://github.com/JetBrains/JetBrainsMono",
  },
];
