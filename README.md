# Upcoming Automations Card

A Home Assistant Lovelace card that shows **which automations are due in the next N minutes** — and, after a restart, **which ones were missed while Home Assistant was down**.

Built for one question: *"Can I restart Home Assistant now without losing a scheduled automation?"* Restarts do not replay past time or sun triggers, so the card answers it in two ways:

- **Upcoming:** automations whose `time`, `sun` or `time_pattern` trigger falls inside the window (default 30 minutes).
- **Missed:** after a restart, automations whose `time`/`sun` trigger fell between shutdown and startup, each with a **Run** button.

![Upcoming Automations Card](images/card.jpg)

<!-- ha-marketplace:exclude-start -->
## Installation

### HACS / Marketplace (recommended)

[![Open your Home Assistant instance and open a repository in the Marketplace.](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=commanderf&repository=upcoming-automations-card&category=plugin)

Add this repository as a custom repository (category **Dashboard**), install it and reload your browser.

### Manual

1. Copy `upcoming-automations-card.js` to `/config/www/community/upcoming-automations-card/`.
2. Add it as a dashboard resource: URL `/local/community/upcoming-automations-card/upcoming-automations-card.js`, type **JavaScript module**.
3. Reload the browser.
<!-- ha-marketplace:exclude-end -->

## Usage

```yaml
type: custom:upcoming-automations-card
minutes: 30
```

All options are also editable in the visual editor (dashboard → edit card).

| Option | Default | Meaning |
|---|---|---|
| `minutes` | `30` | Window in minutes |
| `title` | – | Custom title |
| `max_rows` | `5` | Maximum rows |
| `warn_minutes` | `5` | Highlight rows from this point |
| `exclude` | `[]` | Automations that are never shown |
| `hide_recurring` | `true` | Hide automations that only use `time_pattern` (e.g. every 5 minutes) |
| `show_missed` | `true` | Show automations missed during the last restart |
| `missed_max_hours` | `6` | Ignore downtime windows longer than this |
| `show_footer` | `true` | Show the footer line |

## Missed automations after a restart

The card reads four helpers. Have your shutdown/startup automations write them:

| Helper | Written on |
|---|---|
| `input_datetime.ha_last_stop` | `homeassistant` / `shutdown` |
| `input_datetime.ha_last_start` | `event` / `homeassistant_started` |
| `input_datetime.sunrise_at_stop` | `sun.sun.next_rising` at shutdown |
| `input_datetime.sunset_at_stop` | `sun.sun.next_setting` at shutdown |

Example for the shutdown automation:

```yaml
actions:
  - parallel:
      - action: input_datetime.set_datetime
        target: { entity_id: input_datetime.ha_last_stop }
        data: { timestamp: "{{ now().timestamp() }}" }
      - action: input_datetime.set_datetime
        target: { entity_id: input_datetime.sunrise_at_stop }
        data: { timestamp: "{{ as_timestamp(state_attr('sun.sun', 'next_rising'), 0) }}" }
      - action: input_datetime.set_datetime
        target: { entity_id: input_datetime.sunset_at_stop }
        data: { timestamp: "{{ as_timestamp(state_attr('sun.sun', 'next_setting'), 0) }}" }
```

and for the startup automation:

```yaml
actions:
  - action: input_datetime.set_datetime
    target: { entity_id: input_datetime.ha_last_start }
    data: { timestamp: "{{ now().timestamp() }}" }
```

The helper IDs can be changed with `missed_stop_entity`, `missed_start_entity`, `missed_sunrise_entity` and `missed_sunset_entity`.

**Run** calls `automation.trigger` with `skip_condition: true`, so conditions are intentionally not evaluated. Rows disappear after they are run, and automations whose `last_triggered` is newer than the shutdown are never offered.

## Limits (by design)

- Only deterministic triggers are evaluated: `time`, `sun`, `time_pattern`. `state`, `event`, `template`, device and calendar triggers do not appear.
- Conditions are **not** evaluated. The card says "trigger is due", not "the automation will run".
- Blueprint automations are not listed: their triggers live in the blueprint.
- Disabled automations are skipped, and so is a trigger with `enabled: false`.
- `time_pattern` automations are never offered as missed — they resume by themselves.
- A missed window needs a graceful shutdown (helpers written). After a power loss without shutdown there is no window, and nothing is shown.
- The config API needs an admin user.

## Requirements

Home Assistant 2026.12 or newer for reading automation configs (`automation/config`); older versions fall back to `config/automation/config/<id>`.

## Deutsch

Kurzfassung für den deutschsprachigen Einsatz.

**Was sie macht:** Zeigt in einer Lovelace-Karte, welche Automationen in den nächsten N Minuten fällig werden – und nach einem Neustart, welche während der Ausfallzeit fällig gewesen wären, jeweils mit **Ausführen**-Button. Gedacht für die Frage „Kann ich Home Assistant jetzt neu starten?".

**Installation:** Über den Badge oben als Custom Repository hinzufügen (Kategorie Dashboard) oder die Datei `upcoming-automations-card.js` nach `/config/www/community/upcoming-automations-card/` kopieren und als Ressource (Typ JavaScript-Modul) eintragen. Danach den Browser neu laden.

**Verwendung:**

```yaml
type: custom:upcoming-automations-card
minutes: 30
```

Alle Optionen lassen sich im grafischen Editor der Karte ändern.

**Wichtigste Optionen:** `minutes` (Zeitfenster, Standard 30), `max_rows` (5), `warn_minutes` (Hervorhebung ab 5), `hide_recurring` (Intervall-Automationen ausblenden, Standard an), `show_missed` (verpasste Automationen anzeigen, Standard an), `missed_max_hours` (Ausfallzeit-Deckel, 6), `exclude` (nie anzeigen), `show_footer`.

**Verpasste Automationen:** Dafür schreiben zwei Automationen vier Helfer:

| Helfer | Geschrieben beim |
|---|---|
| `input_datetime.ha_last_stop` | geordneter Stop (`homeassistant` / `shutdown`) |
| `input_datetime.ha_last_start` | vollständiger Start (`event` / `homeassistant_started`) |
| `input_datetime.sunrise_at_stop` | `sun.sun.next_rising` beim Stop |
| `input_datetime.sunset_at_stop` | `sun.sun.next_setting` beim Stop |

Beispiel für die Stop-Automation:

```yaml
actions:
  - parallel:
      - action: input_datetime.set_datetime
        target: { entity_id: input_datetime.ha_last_stop }
        data: { timestamp: "{{ now().timestamp() }}" }
      - action: input_datetime.set_datetime
        target: { entity_id: input_datetime.sunrise_at_stop }
        data: { timestamp: "{{ as_timestamp(state_attr('sun.sun', 'next_rising'), 0) }}" }
      - action: input_datetime.set_datetime
        target: { entity_id: input_datetime.sunset_at_stop }
        data: { timestamp: "{{ as_timestamp(state_attr('sun.sun', 'next_setting'), 0) }}" }
```

und für die Start-Automation:

```yaml
actions:
  - action: input_datetime.set_datetime
    target: { entity_id: input_datetime.ha_last_start }
    data: { timestamp: "{{ now().timestamp() }}" }
```

Andere Helfer lassen sich über `missed_stop_entity`, `missed_start_entity`, `missed_sunrise_entity` und `missed_sunset_entity` einstellen.

**Grenzen:** Nur `time`-, `sun`- und `time_pattern`-Trigger; Bedingungen werden nicht geprüft; Blueprint-Automationen erscheinen nicht; Intervall-Automationen werden nie als verpasst angeboten; ohne geordneten Stop (z. B. Stromausfall) gibt es kein Ausfallfenster. Die Config-API verlangt einen Admin-Benutzer.

## Development

```bash
node --check src/upcoming-automations-card.js
node test/logic.test.mjs
```

## License

MIT — see [LICENSE](LICENSE).
