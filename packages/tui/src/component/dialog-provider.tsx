import { createMemo, createSignal, onMount, Show } from "solid-js"
import { useLocal } from "../context/local"
import { useSync } from "../context/sync"
import { map, pipe, sortBy } from "remeda"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useSDK } from "../context/sdk"
import { DialogPrompt } from "../ui/dialog-prompt"
import { Link } from "../ui/link"
import { useTheme } from "../context/theme"
import { TextAttributes } from "@opentui/core"
import type { ProviderAuthAuthorization, ProviderAuthMethod } from "@dev-ai/sdk/v2"
import { DialogModel } from "./dialog-model"
import { useToast } from "../ui/toast"
import { isConsoleManagedProvider } from "../util/provider-origin"
import { useConnected } from "./use-connected"
import { useBindings } from "../keymap"
import { useClipboard } from "../context/clipboard"
import { Spinner } from "./spinner"

// DeV: providers with a free tier first, so anyone can start without paying.
const FREE_TIER = [
  "nvidia",
  "google",
  "openrouter",
  "groq",
  "mistral",
  "cohere",
  "huggingface",
  "cloudflare-workers-ai",
  "freellmapi",
]
// Where each free provider hands out keys, and what its free tier gives. Each free key is one more place the free
// router can switch to when another provider hits its limit, so the guide asks for a few.
const FREE_KEYS: Record<string, { url: string; note: string }> = {
  nvidia: { url: "https://build.nvidia.com/settings/api-keys", note: "Many open models, about 40 requests a minute." },
  google: {
    url: "https://aistudio.google.com/apikey",
    note: "Gemini models with a small daily allowance. Google may use free-tier prompts to improve its products.",
  },
  openrouter: {
    url: "https://openrouter.ai/settings/keys",
    note: "Free models with a daily request cap, which a one-time $10 top-up raises.",
  },
  groq: { url: "https://console.groq.com/keys", note: "Very fast, but a small per-minute limit: short tasks only." },
  mistral: {
    url: "https://console.mistral.ai/api-keys",
    note: "The free Experiment plan needs phone verification, and its prompts may be used for training.",
  },
  cohere: { url: "https://dashboard.cohere.com/api-keys", note: "A trial key with a monthly call limit." },
  huggingface: { url: "https://huggingface.co/settings/tokens", note: "Small monthly credits for hosted models." },
}
// With this many free providers, one hitting its limit no longer stops the work.
const ENOUGH_FREE = 3

const PROVIDER_PRIORITY: Record<string, number> = Object.fromEntries(
  [...FREE_TIER, "openai", "github-copilot", "anthropic"].map((id, index) => [id, index]),
)

const CUSTOM_PROVIDER_OPTION_VALUE = "__devcode_custom_provider__"
const CUSTOM_PROVIDER_ID = /^[a-z0-9][a-z0-9-_]*$/

type ProviderOptionBase = {
  title: string
  value: string
  description?: string
  category: string
}

type ProviderOption =
  | (ProviderOptionBase & {
      type: "provider"
      providerID: string
    })
  | (ProviderOptionBase & {
      type: "custom"
    })

export function providerOptions(list: { id: string; name: string }[]): ProviderOption[] {
  return [
    ...pipe(
      list,
      sortBy(
        (x) => PROVIDER_PRIORITY[x.id] ?? 99,
        (x) => x.name.toLowerCase(),
        (x) => x.id,
      ),
      map((provider) => ({
        type: "provider" as const,
        title: provider.name,
        value: provider.id,
        providerID: provider.id,
        description: FREE_TIER.includes(provider.id)
          ? provider.id === "freellmapi"
            ? "(many free providers, one key)"
            : provider.id === "groq"
              ? "(free tier, short tasks only)"
              : "(free tier)"
          : {
              anthropic: "(API key)",
              openai: "(ChatGPT Plus/Pro or API key)",
            }[provider.id],
        category: FREE_TIER.includes(provider.id) ? "Free" : provider.id in PROVIDER_PRIORITY ? "Popular" : "Providers",
      })),
    ),
    {
      type: "custom",
      title: "Other",
      value: CUSTOM_PROVIDER_OPTION_VALUE,
      description: "Custom provider",
      category: "Providers",
    },
  ]
}

export function normalizeCustomProviderID(value: string) {
  const providerID = value.trim().replace(/^@ai-sdk\//, "")
  if (!CUSTOM_PROVIDER_ID.test(providerID)) return
  return providerID
}

export function createDialogProviderOptions() {
  const sync = useSync()
  const dialog = useDialog()
  const sdk = useSDK()
  const toast = useToast()
  const { theme } = useTheme()
  const onboarded = useConnected()

  async function promptCustomProviderID(): Promise<string | undefined> {
    const value = await DialogPrompt.show(dialog, "Other", {
      placeholder: "Provider id",
      description: () => (
        <text fg={theme.textMuted}>This only stores a credential. Configure the provider in dev.json to use it.</text>
      ),
    })
    if (value === null) return

    const providerID = normalizeCustomProviderID(value)
    if (providerID) return providerID

    toast.show({
      variant: "error",
      message:
        "Provider ids must start with a lowercase letter or number and only use lowercase letters, numbers, hyphens, and underscores",
    })
    return promptCustomProviderID()
  }

  const options = createMemo(() => {
    return pipe(
      // FreeLLMAPI isn't in the provider catalog; it joins once it's running and its key is saved.
      providerOptions(
        sync.data.provider_next.all.some((item) => item.id === "freellmapi")
          ? sync.data.provider_next.all
          : [...sync.data.provider_next.all, { id: "freellmapi", name: "FreeLLMAPI" }],
      ),
      map((provider) => {
        if (provider.type === "custom") {
          return {
            title: provider.title,
            value: provider.value,
            description: provider.description,
            category: provider.category,
            async onSelect() {
              const providerID = await promptCustomProviderID()
              if (!providerID) return
              return dialog.replace(() => <ApiMethod providerID={providerID} title="API key" custom />)
            },
          }
        }

        const providerID = provider.providerID
        const consoleManaged = isConsoleManagedProvider(sync.data.console_state.consoleManagedProviders, providerID)
        const connected = sync.data.provider_next.connected.includes(providerID)
        const info = sync.data.provider_next.all.find((item) => item.id === providerID)
        // A key in the shell is offered here and only used if chosen; it never connects by itself.
        const shellKey = connected ? undefined : info?.env.find((name) => process.env[name])

        return {
          title: provider.title,
          value: provider.value,
          description: connected
            ? `(connected${info?.source === "config" ? " in dev.json" : ""})`
            : shellKey
              ? `(found ${shellKey} in your shell)`
              : provider.description,
          footer: consoleManaged ? sync.data.console_state.activeOrgName : undefined,
          category: provider.category,
          gutter: connected && onboarded() ? () => <text fg={theme.success}>✓</text> : undefined,
          async onSelect() {
            if (consoleManaged) return

            if (shellKey) {
              const use = await new Promise<boolean | null>((resolve) => {
                dialog.replace(
                  () => (
                    <DialogSelect
                      title={`Connect ${provider.title}`}
                      options={[
                        { title: `Use ${shellKey} from your shell`, value: true },
                        { title: "Connect another way", value: false },
                      ]}
                      onSelect={(option) => resolve(option.value)}
                    />
                  ),
                  () => resolve(null),
                )
              })
              if (use === null) return
              if (use) {
                await sdk.client.auth.set({
                  providerID,
                  auth: { type: "api", key: process.env[shellKey] ?? "" },
                })
                dialog.replace(() => <Connecting />)
                await sync.bootstrap()
                return dialog.replace(() => <DialogModel providerID={providerID} />)
              }
            }

            const methods = sync.data.provider_auth[providerID] ?? [
              {
                type: "api",
                label: "API key",
              },
            ]
            let index: number | null = 0
            if (methods.length > 1) {
              index = await new Promise<number | null>((resolve) => {
                dialog.replace(
                  () => (
                    <DialogSelect
                      title="Select auth method"
                      options={methods.map((x, index) => ({
                        title: x.label,
                        value: index,
                      }))}
                      onSelect={(option) => resolve(option.value)}
                    />
                  ),
                  () => resolve(null),
                )
              })
            }
            if (index == null) return
            const method = methods[index]
            if (method.type === "oauth") {
              let inputs: Record<string, string> | undefined
              if (method.prompts?.length) {
                const value = await PromptsMethod({
                  dialog,
                  prompts: method.prompts,
                })
                if (!value) return
                inputs = value
              }

              const result = await sdk.client.provider.oauth.authorize({
                providerID,
                method: index,
                inputs,
              })
              if (result.error) {
                toast.show({
                  variant: "error",
                  message: JSON.stringify(result.error),
                })
                dialog.clear()
                return
              }
              if (result.data?.method === "code") {
                dialog.replace(() => (
                  <CodeMethod providerID={providerID} title={method.label} index={index} authorization={result.data!} />
                ))
              }
              if (result.data?.method === "auto") {
                dialog.replace(() => (
                  <AutoMethod providerID={providerID} title={method.label} index={index} authorization={result.data!} />
                ))
              }
            }
            if (method.type === "api") {
              let metadata: Record<string, string> | undefined
              if (method.prompts?.length) {
                const value = await PromptsMethod({ dialog, prompts: method.prompts })
                if (!value) return
                metadata = value
              }
              return dialog.replace(() => (
                <ApiMethod providerID={providerID} title={method.label} metadata={metadata} />
              ))
            }
          },
        }
      }),
    )
  })
  return options
}

export function DialogProvider() {
  const options = createDialogProviderOptions()
  return <DialogSelect title="Connect a provider" options={options()} />
}

interface AutoMethodProps {
  index: number
  providerID: string
  title: string
  authorization: ProviderAuthAuthorization
}
function AutoMethod(props: AutoMethodProps) {
  const { theme } = useTheme()
  const sdk = useSDK()
  const dialog = useDialog()
  const sync = useSync()
  const toast = useToast()
  const clipboard = useClipboard()

  useBindings(() => ({
    bindings: [
      {
        key: "c",
        desc: "Copy provider code",
        group: "Dialog",
        cmd: () => {
          const code =
            props.authorization.instructions.match(/[A-Z0-9]{4}-[A-Z0-9]{4,5}/)?.[0] ?? props.authorization.url
          clipboard
            .write?.(code)
            .then(() => toast.show({ message: "Copied to clipboard", variant: "info" }))
            .catch(toast.error)
        },
      },
    ],
  }))

  onMount(async () => {
    const result = await sdk.client.provider.oauth.callback({
      providerID: props.providerID,
      method: props.index,
    })
    if (result.error) {
      toast.show({
        variant: "error",
        message:
          "name" in result.error && result.error.name === "ProviderAuthOauthCallbackFailed"
            ? "OAuth authorization failed. Try /connect again."
            : JSON.stringify(result.error),
      })
      dialog.clear()
      return
    }
    dialog.replace(() => <Connecting />)
    await sync.bootstrap()
    dialog.replace(() => <DialogModel providerID={props.providerID} />)
  })

  return (
    <box paddingLeft={2} paddingRight={2} gap={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text}>
          {props.title}
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <box gap={1}>
        <Link href={props.authorization.url} fg={theme.primary} />
        <text fg={theme.textMuted}>{props.authorization.instructions}</text>
      </box>
      <text fg={theme.textMuted}>Waiting for authorization…</text>
      <text fg={theme.text}>
        c <span style={{ fg: theme.textMuted }}>copy</span>
      </text>
    </box>
  )
}

interface CodeMethodProps {
  index: number
  title: string
  providerID: string
  authorization: ProviderAuthAuthorization
}
function CodeMethod(props: CodeMethodProps) {
  const { theme } = useTheme()
  const sdk = useSDK()
  const sync = useSync()
  const dialog = useDialog()
  const [error, setError] = createSignal(false)

  return (
    <DialogPrompt
      title={props.title}
      placeholder="Authorization code"
      onConfirm={async (value) => {
        const { error } = await sdk.client.provider.oauth.callback({
          providerID: props.providerID,
          method: props.index,
          code: value,
        })
        if (!error) {
          dialog.replace(() => <Connecting />)
          await sync.bootstrap()
          dialog.replace(() => <DialogModel providerID={props.providerID} />)
          return
        }
        setError(true)
      }}
      description={() => (
        <box gap={1}>
          <text fg={theme.textMuted}>{props.authorization.instructions}</text>
          <Link href={props.authorization.url} fg={theme.primary} />
          <Show when={error()}>
            <text fg={theme.error}>Invalid code</text>
          </Show>
        </box>
      )}
    />
  )
}

interface ApiMethodProps {
  providerID: string
  title: string
  metadata?: Record<string, string>
  custom?: boolean
}
function ApiMethod(props: ApiMethodProps) {
  const dialog = useDialog()
  const local = useLocal()
  const sdk = useSDK()
  const sync = useSync()
  const toast = useToast()
  const { theme } = useTheme()

  return (
    <DialogPrompt
      title={props.title}
      placeholder="API key"
      description={() =>
        ({
          freellmapi: (
            <box gap={1}>
              <text fg={theme.textMuted}>
                FreeLLMAPI runs on your machine and combines the free tiers of many providers behind one key. It is a
                separate open-source app for personal use. The capacity is large but not unlimited, and you add a key
                for each provider you want in it.
              </text>
              <text fg={theme.text}>
                Install it from <span style={{ fg: theme.primary }}>https://github.com/tashfeenahmed/freellmapi</span>,
                open <span style={{ fg: theme.primary }}>http://localhost:3001</span>, add your keys, then paste its
                unified key here.
              </text>
            </box>
          ),
        })[props.providerID] ??
        (FREE_KEYS[props.providerID]
          ? (
              <box gap={1}>
                <text fg={theme.textMuted}>{FREE_KEYS[props.providerID].note}</text>
                <text fg={theme.text}>
                  Get a free key at <span style={{ fg: theme.primary }}>{FREE_KEYS[props.providerID].url}</span> and
                  paste it here. DeV checks it before saving.
                </text>
              </box>
            )
          : undefined)
      }
      onConfirm={async (value) => {
        if (!value) return
        dialog.replace(() => <Connecting />)
        const checked = await sdk.client.provider.key
          .check({ providerID: props.providerID, key: value })
          .then((result) => result.data)
          .catch(() => undefined)
        if (checked?.status === "rejected") {
          toast.show({
            variant: "error",
            message: `The provider rejected that key${checked.message ? `: ${checked.message}` : ""}. Check it and paste it again.`,
          })
          dialog.replace(() => <ApiMethod {...props} />)
          return
        }
        await sdk.client.auth.set({
          providerID: props.providerID,
          auth: {
            type: "api",
            key: value,
            ...(props.metadata ? { metadata: props.metadata } : {}),
          },
        })
        await sync.bootstrap()
        if (props.providerID === "freellmapi" && !sync.data.provider_next.connected.includes("freellmapi")) {
          toast.show({
            variant: "warning",
            message: "Key saved, but FreeLLMAPI isn't answering on localhost:3001. Start it and it will connect.",
          })
          dialog.clear()
          return
        }
        if (props.custom && !sync.data.provider_next.all.some((provider) => provider.id === props.providerID)) {
          toast.show({
            variant: "info",
            message: `Saved credential for ${props.providerID}. Configure it in dev.json to use it.`,
          })
          dialog.clear()
          return
        }
        // A free key goes straight to the free router, which skips any model that's busy or stuck.
        if (FREE_TIER.includes(props.providerID)) {
          local.model.set({ providerID: "auto", modelID: "free" }, { recent: true })
          const free = sync.data.provider_next.connected.filter((id) => FREE_TIER.includes(id)).length
          if (free >= ENOUGH_FREE) {
            toast.show({ variant: "success", message: "Connected. DeV will use the best free model it can reach." })
            dialog.clear()
            return
          }
          // Back to the list, so a few free keys go in one sitting.
          toast.show({
            variant: "success",
            message: `Connected (${free} free provider${free === 1 ? "" : "s"}). Add another so DeV can switch when one hits its limit, or press Esc to start.`,
          })
          dialog.replace(() => <DialogProvider />)
          return
        }
        dialog.replace(() => <DialogModel providerID={props.providerID} />)
      }}
    />
  )
}

interface PromptsMethodProps {
  dialog: ReturnType<typeof useDialog>
  prompts: NonNullable<ProviderAuthMethod["prompts"]>[number][]
}
async function PromptsMethod(props: PromptsMethodProps) {
  const inputs: Record<string, string> = {}
  for (const prompt of props.prompts) {
    if (prompt.when) {
      const value = inputs[prompt.when.key]
      if (value === undefined) continue
      const matches = prompt.when.op === "eq" ? value === prompt.when.value : value !== prompt.when.value
      if (!matches) continue
    }

    if (prompt.type === "select") {
      const value = await new Promise<string | null>((resolve) => {
        props.dialog.replace(
          () => (
            <DialogSelect
              title={prompt.message}
              options={prompt.options.map((x) => ({
                title: x.label,
                value: x.value,
                description: x.hint,
              }))}
              onSelect={(option) => resolve(option.value)}
            />
          ),
          () => resolve(null),
        )
      })
      if (value === null) return null
      inputs[prompt.key] = value
      continue
    }

    const value = await new Promise<string | null>((resolve) => {
      props.dialog.replace(
        () => (
          <DialogPrompt title={prompt.message} placeholder={prompt.placeholder} onConfirm={(value) => resolve(value)} />
        ),
        () => resolve(null),
      )
    })
    if (value === null) return null
    inputs[prompt.key] = value
  }
  return inputs
}

// Shown while the provider checks the key and DeV loads its models; without it the dialog looked stuck.
function Connecting() {
  const { theme } = useTheme()
  return (
    <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <text attributes={TextAttributes.BOLD} fg={theme.text}>
        Connecting
      </text>
      <Spinner>Checking the login and loading its models…</Spinner>
    </box>
  )
}
