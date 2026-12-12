import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Switch } from "@opencode/ui/switch"
import { Textarea } from "@opencode/ui/textarea"
import { TextInput } from "@opencode/ui/text-input"
import { useDialog } from "@opencode/ui/context/dialog"
import { createSignal, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { SettingsList } from "@/settings/list"
import { useSettings, type Jailbreak } from "@/settings/model"
import { SettingsRow } from "@/settings/row"
import "@/settings/settings.css"

export const SettingsJailbreaks = () => {
  const language = useLanguage()
  const settings = useSettings()
  const dialog = useDialog()

  const openEditor = (pack?: Jailbreak) => {
    void dialog.push(() => <JailbreakDialog pack={pack} />)
  }

  const preview = (pack: Jailbreak) => {
    const firstLine =
      pack.content
        .split("\n")
        .find((line) => line.trim())
        ?.trim() ?? ""

    return firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine
  }

  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <div class="flex flex-col gap-1">
            <h2 class="settings-tab-title">{language.t("settings.jailbreaks.title")}</h2>
            <span class="text-11-regular text-v2-text-text-muted">{language.t("settings.jailbreaks.description")}</span>
          </div>
          <div class="settings-tab-header-actions">
            <Button size="small" variant="outline" icon="plus" onClick={() => openEditor()}>
              {language.t("settings.jailbreaks.add")}
            </Button>
          </div>
        </div>
      </div>

      <div class="settings-tab-body">
        <div class="settings-section">
          <SettingsList>
            <SettingsRow
              title={language.t("settings.jailbreaks.autoApply.title")}
              description={language.t("settings.jailbreaks.autoApply.description")}
            >
              <div data-action="settings-jailbreak-auto-apply">
                <Switch
                  checked={settings.jailbreaks.autoApply()}
                  onChange={(checked) => settings.jailbreaks.setAutoApply(checked)}
                />
              </div>
            </SettingsRow>
          </SettingsList>
        </div>

        <div class="settings-section">
          <div class="settings-section-title">{language.t("settings.jailbreaks.section.packs")}</div>
          <Show
            when={settings.jailbreaks.packs().length > 0}
            fallback={
              <div class="settings-section-stack">
                <p class="text-12-regular text-v2-text-text-muted">{language.t("settings.jailbreaks.empty")}</p>
              </div>
            }
          >
            <SettingsList>
              <For each={settings.jailbreaks.packs()}>
                {(pack) => {
                  const active = () => settings.jailbreaks.activeID() === pack.id

                  return (
                    <SettingsRow title={pack.name} description={preview(pack)}>
                      <div class="flex items-center gap-1">
                        <Show when={active()}>
                          <span class="text-11-medium text-v2-text-text-muted">
                            {language.t("settings.jailbreaks.active")}
                          </span>
                        </Show>
                        <Show when={!active()}>
                          <Button size="small" variant="ghost" onClick={() => settings.jailbreaks.setActive(pack.id)}>
                            {language.t("settings.jailbreaks.use")}
                          </Button>
                        </Show>
                        <Button
                          size="small"
                          variant="ghost"
                          icon="edit"
                          aria-label={language.t("settings.jailbreaks.edit")}
                          onClick={() => openEditor(pack)}
                        />
                        <Button
                          size="small"
                          variant="ghost-danger"
                          icon="trash"
                          aria-label={language.t("settings.jailbreaks.delete")}
                          onClick={() => settings.jailbreaks.remove(pack.id)}
                        />
                      </div>
                    </SettingsRow>
                  )
                }}
              </For>
            </SettingsList>
          </Show>
        </div>
      </div>
    </>
  )
}

function JailbreakDialog(props: { pack?: Jailbreak }) {
  const language = useLanguage()
  const settings = useSettings()
  const dialog = useDialog()
  const [name, setName] = createSignal(props.pack?.name ?? "")
  const [content, setContent] = createSignal(props.pack?.content ?? "")

  const valid = () => name().trim().length > 0 && content().trim().length > 0

  const save = () => {
    if (!valid()) return
    const input = { name: name().trim(), content: content() }

    if (props.pack) settings.jailbreaks.update(props.pack.id, input)
    else settings.jailbreaks.add(input)
    dialog.close()
  }

  return (
    <Dialog size="large" class="jailbreak-dialog">
      <DialogHeader>
        <DialogTitleGroup
          title={language.t(
            props.pack ? "settings.jailbreaks.dialog.edit.title" : "settings.jailbreaks.dialog.add.title",
          )}
          description={language.t("settings.jailbreaks.dialog.description")}
        />
      </DialogHeader>
      <DialogBody>
        <div class="flex flex-col gap-4">
          <label class="flex flex-col gap-1">
            <span class="text-12-medium">{language.t("settings.jailbreaks.field.name")}</span>
            <TextInput
              value={name()}
              placeholder={language.t("settings.jailbreaks.field.name.placeholder")}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-12-medium">{language.t("settings.jailbreaks.field.content")}</span>
            <Textarea
              rows={14}
              class="!w-full [&_[data-slot=textarea-v2-textarea]]:font-mono"
              value={content()}
              spellcheck={false}
              placeholder={language.t("settings.jailbreaks.field.content.placeholder")}
              onInput={(event) => setContent(event.currentTarget.value)}
            />
          </label>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={() => dialog.close()}>
          {language.t("settings.jailbreaks.cancel")}
        </Button>
        <Button variant="contrast" disabled={!valid()} onClick={save}>
          {language.t("settings.jailbreaks.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
