# ULTRON — NVIDIA NIM Dual-Key AI Provider Integration

## Executive Summary

ULTRON features a multi-provider AI architecture that supports:
1. **Google Gemini** (Primary Cloud Multimodal: Gemini 4 Hydrogen / Gemini 2.5 Flash with Grounded Google Search and Computer Vision pipeline).
2. **NVIDIA NIM** (High-Throughput Instruction & Reasoning: Llama 3.3 70B Instruct / Gemma 3 12B IT with automated dual-key failover).
3. **Local Ollama** (100% On-Device Airgapped Fallback: Qwen 3.5 2B / Llama 3.2).

The NVIDIA integration is implemented purely server-side in `server/nvidia.ts` and integrated across the companion router (`server/companionRouter.ts`), OpenAI-compatible API routes (`server.ts`), and the Engineering Console (`frontend/src/pages/EngineeringPage.tsx`).

---

## 1. Environment Variable Configuration

In Google AI Studio Secrets, the two NVIDIA API keys are provisioned under the following exact environment variable names:

| Key Role | Exact Environment Variable Name | Canonical Alias | Status |
| :--- | :--- | :--- | :--- |
| **Primary Slot** | `NVIDIABuild-Autogen-11` | `NVIDIA_API_KEY_1` / `NVIDIA_API_KEY` | Preferred Active Key |
| **Secondary Slot** | `NVIDIABuild-Autogen-42` | `NVIDIA_API_KEY_2` | Automatic Standby Failover |

### Endpoint Configuration
Both keys connect to the NVIDIA NIM API Catalog:
- **Default Endpoint**: `https://integrate.api.nvidia.com/v1`
- **Primary Slot Override**: `NVIDIA_ENDPOINT_1`
- **Secondary Slot Override**: `NVIDIA_ENDPOINT_2`
- **Global Base URL Override**: `NVIDIA_BASE_URL`

### Model Selection
- **Default Model**: `meta/llama-3.3-70b-instruct` (Configurable via `NVIDIA_MODEL`)
- **Alternative Supported Models**: `google/gemma-3-12b-it`, `nvidia/llama-3.1-nemotron-70b-instruct`

### Provider Preference Override
- `ULTRON_PREFER_PROVIDER=nvidia`: Forces Ultron Companion to prefer NVIDIA NIM over Gemini.
- `ULTRON_PREFER_PROVIDER=gemini`: Prefers Gemini and falls back to NVIDIA NIM on quota error.
- Default behavior: Prefers Gemini when configured; if Gemini is unconfigured or exhausts quota, seamlessly routes to NVIDIA NIM; if both are unconfigured, routes to local Ollama.

---

## 2. Zero-Exposure Security Guarantees

In accordance with strict security requirements:

1. **Server-Side Only**:
   - Environment variables are read exclusively inside Node.js (`server/nvidia.ts`).
   - No `VITE_` prefix is used; Vite's client bundle builder never bundles or leaks these variables to browser JavaScript.

2. **Zero Credentials in API Responses & Status**:
   - The `/v1/providers/status` endpoint returns `configured: boolean`, `activeKeySlot: "primary" | "secondary"`, and the environment variable names (`primaryEnvName`, `secondaryEnvName`).
   - The raw secret values (`nvapi-...`) are never included in JSON payloads.

3. **Log & Trace Redaction**:
   - The `redactSecrets()` utility in `server/safety.ts` contains regex matching `\bnvapi-[0-9A-Za-z_-]{20,}\b` which scrubs any accidental trace to `[REDACTED_NVIDIA_KEY]`.
   - The Autonomous Engineering Security Agent (`src/ultron/engineering/security_agent.py`) audits all repository code and diffs for `nvapi-` token leaks.

4. **Git & Release Exclusion**:
   - `.env`, `.env.local`, `secrets.env`, and `.credentials` are explicitly ignored in `.gitignore`.
   - Migration archives and release scripts verify that no credential files are bundled.

---

## 3. Circuit Breaker & Dual-Key Failover Logic

The `NvidiaProviderManager` implements an automated state machine to protect against rate limits and service interruptions:

```
[Incoming Request]
        │
        ▼
[Check Primary Slot (NVIDIABuild-Autogen-11)]
        │
        ├─► If cooling down ──────────────┐
        │                                 │
        ▼                                 ▼
[Attempt Primary Key Request]      [Attempt Secondary Key (NVIDIABuild-Autogen-42)]
        │                                 │
        ├─► 200 OK: Return response       ├─► 200 OK: Return response (Failover Count +1)
        │                                 │
        └─► 429 / Quota / 5xx Error       └─► 429 / Quota / 5xx Error
                 │                                 │
                 ▼                                 ▼
       [Trip Circuit Breaker]            [Raise Clean NvidiaProviderError]
       - Mark Primary Cooling (60s)       - Redact all tokens in message
       - Rotate to Secondary Slot         - Seamless fallback to companion echo/Ollama
       - Retry request on Secondary
```

### Key Circuit Breaker Features
- **Rate-Limit Detection**: Traps HTTP 429 responses and inspects response bodies for `quota` or `rate limit` triggers.
- **Cooling Period**: Places the rate-limited slot in a 60-second cooldown period before retrying.
- **Immediate Retries**: Automatically transparently dispatches the pending call to the secondary slot without dropping the user's conversation turn or engineering task.
- **Timeout Protection**: Enforces an `AbortController` timeout (default 30,000 ms) so stalled network connections fail fast.

---

## 4. Local Ubuntu 26.04 Deployment Setup

> **CRITICAL**: Google AI Studio Secrets exist only inside the Google AI Studio container and **cannot** be transferred automatically to your local Ubuntu workstation (`~/Documents/OpenUltron-Complete-Source`).
> Do **NOT** copy or commit secret values to version control.

To securely configure your NVIDIA keys on your actual Ubuntu environment (Ubuntu 26.04.1 LTS on Dell Latitude 5520):

### Method A: User-Level Environment File (Recommended)

1. Create a secure configuration file with restricted 0600 permissions:
   ```bash
   mkdir -p ~/.config/ultron
   cat << 'EOF' > ~/.config/ultron/secrets.env
   # NVIDIA NIM API Keys
   NVIDIABuild-Autogen-11=your_nvidia_api_key_1_here
   NVIDIABuild-Autogen-42=your_nvidia_api_key_2_here

   # Canonical Aliases
   NVIDIA_API_KEY_1=your_nvidia_api_key_1_here
   NVIDIA_API_KEY_2=your_nvidia_api_key_2_here

   # Gemini API Key (if configured)
   GEMINI_API_KEY=your_gemini_key_here
   EOF

   chmod 600 ~/.config/ultron/secrets.env
   ```

2. Load this environment file in `openultron` or your shell:
   ```bash
   # Add to ~/.bashrc or execute before launching start-ultron-linux.sh:
   set -a
   source ~/.config/ultron/secrets.env
   set +a
   ```

### Method B: Systemd User Service Integration

If running Ultron as a systemd user service:
```ini
# ~/.config/systemd/user/openultron.service.d/override.conf
[Service]
EnvironmentFile=%h/.config/ultron/secrets.env
```
Then reload systemd:
```bash
systemctl --user daemon-reload
systemctl --user restart openultron.service
```

---

## 5. Verification & Testing

All unit tests verify provider operation using **mock credentials and mocked HTTP responses**:
- Real API calls are **never** made during automated tests.
- Run the test suite:
  ```bash
  node --experimental-strip-types --test server/nvidia.test.ts
  ```
- The Engineering Console at `/engineering` displays live status under **AI Provider Architecture & Dual-Key NIM Routing** without exposing secret tokens.
