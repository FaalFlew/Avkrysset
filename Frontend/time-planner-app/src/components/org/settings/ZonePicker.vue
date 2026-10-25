<script setup lang="ts">
/**
 * ZonePicker — choose an IANA time zone: a field showing the current zone with its offset
 * ("America/New_York (UTC−05:00)") that opens a searchable list of every zone the browser knows
 * (supportedTimeZones). Search matches city/region words and offsets ("oslo", "new york",
 * "+05:45", "-03:00"). Zones are listed and saved under their current names even where the
 * browser reports a legacy id ("Asia/Kolkata", not "Asia/Calcutta"); the old name still matches.
 * Keyboard: type to filter, ↑/↓ to move, Enter to pick, Esc to close.
 * Props:
 *   modelValue: string — IANA zone (v-model)
 *   label: string
 *   hint?: string
 *   error?: string
 *   disabled?: boolean
 */
import { computed, nextTick, ref, useId, watch } from "vue";
import { Check, ChevronDown, CircleAlert, Globe, Search } from "lucide-vue-next";
import { UiButton, UiDialog } from "@/components/ui";
import { formatZoneLabel, getActiveTimeZone, supportedTimeZones } from "@/lib/datetime";
import { currentZoneName, zoneChoices } from "@/lib/zoneNames";

const model = defineModel<string>({ required: true });
const props = withDefaults(
  defineProps<{ label: string; hint?: string; error?: string; disabled?: boolean }>(),
  { hint: undefined, error: undefined, disabled: false }
);

const uid = useId();
const labelId = `zone-label-${uid}`;
const hintId = `zone-hint-${uid}`;
const errorId = `zone-error-${uid}`;
const listId = `zone-list-${uid}`;
const optionId = (index: number) => `zone-opt-${uid}-${index}`;

/** Results shown at once (keep typing to narrow the rest). */
const MAX_RESULTS = 80;

const open = ref(false);
const query = ref("");
const active = ref(0);
const listEl = ref<HTMLElement | null>(null);

/** The selected zone under its current name (a stored legacy id reads as its new name). */
const selected = computed(() => (model.value ? currentZoneName(model.value) : ""));
const currentLabel = computed(() => (selected.value ? formatZoneLabel(selected.value) : "Choose a time zone"));
const describedBy = computed(() => [props.hint ? hintId : "", props.error ? errorId : ""].filter(Boolean).join(" ") || undefined);

interface ZoneOption {
  zone: string;
  label: string;
  /** Lower-case words to match: the zone (and legacy ids) with spaces for "_" and "/", plus its offset label. */
  haystack: string;
}

let allOptions: ZoneOption[] | null = null;
function options(): ZoneOption[] {
  if (!allOptions) {
    // The stored zone is offered even when the browser's list lacks it.
    const zones = model.value ? [...supportedTimeZones(), model.value] : supportedTimeZones();
    allOptions = zoneChoices(zones).map(({ zone, aliases }) => {
      const label = formatZoneLabel(zone);
      const names = [zone, ...aliases].map((name) => `${name} ${name.replace(/[_/]/g, " ")}`).join(" ");
      const haystack = `${names} ${label.replace(/−/g, "-")}`.toLowerCase();
      return { zone, label, haystack };
    });
  }
  return allOptions;
}

const normalizedQuery = computed(() =>
  query.value
    .trim()
    .toLowerCase()
    .replace(/−/g, "-")
    .split(/\s+/)
    .filter(Boolean)
);

/** A zone whose name or city starts with the query ("utc" → UTC, "new y" → America/New_York) is listed first. */
function startsWithQuery(option: ZoneOption, query: string): boolean {
  const zone = option.zone.toLowerCase().replace(/_/g, " ");
  const city = zone.slice(zone.lastIndexOf("/") + 1);
  return zone.startsWith(query) || city.startsWith(query);
}

const matches = computed(() => {
  if (!open.value) return [];
  const words = normalizedQuery.value;
  const list = options();
  if (words.length === 0) return list;
  const found = list.filter((o) => words.every((w) => o.haystack.includes(w)));
  const query = words.join(" ");
  return [...found.filter((o) => startsWithQuery(o, query)), ...found.filter((o) => !startsWithQuery(o, query))];
});
const shown = computed(() => matches.value.slice(0, MAX_RESULTS));
const moreCount = computed(() => Math.max(0, matches.value.length - MAX_RESULTS));
const deviceZone = currentZoneName(getActiveTimeZone());

watch(query, () => {
  active.value = 0;
});

function openPicker(): void {
  if (props.disabled) return;
  query.value = "";
  open.value = true;
  void nextTick(() => {
    const index = shown.value.findIndex((o) => o.zone === selected.value);
    active.value = index >= 0 ? index : 0;
    scrollActiveIntoView();
  });
}

function pick(option: ZoneOption | undefined): void {
  if (!option) return;
  model.value = option.zone;
  open.value = false;
}

function scrollActiveIntoView(): void {
  void nextTick(() => {
    listEl.value?.querySelector<HTMLElement>(`#${CSS.escape(optionId(active.value))}`)?.scrollIntoView({ block: "nearest" });
  });
}

function onKeydown(event: KeyboardEvent): void {
  const count = shown.value.length;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (count === 0) return;
    active.value = (active.value + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
    scrollActiveIntoView();
  } else if (event.key === "Home" && event.ctrlKey) {
    active.value = 0;
    scrollActiveIntoView();
  } else if (event.key === "End" && event.ctrlKey) {
    active.value = Math.max(0, count - 1);
    scrollActiveIntoView();
  } else if (event.key === "Enter") {
    event.preventDefault();
    pick(shown.value[active.value]);
  }
}
</script>

<template>
  <div class="zone-picker" :class="{ 'has-error': !!error }">
    <span :id="labelId" class="zone-picker__label">{{ label }}</span>
    <button
      type="button"
      class="zone-picker__field"
      :disabled="disabled"
      aria-haspopup="dialog"
      :aria-labelledby="`${labelId} ${labelId}-value`"
      :aria-describedby="describedBy"
      :aria-invalid="error ? 'true' : undefined"
      @click="openPicker"
    >
      <Globe :size="16" class="zone-picker__icon" aria-hidden="true" />
      <span :id="`${labelId}-value`" class="zone-picker__value">{{ currentLabel }}</span>
      <ChevronDown :size="16" class="zone-picker__chevron" aria-hidden="true" />
    </button>
    <p v-if="hint" :id="hintId" class="zone-picker__hint">{{ hint }}</p>
    <p v-if="error" :id="errorId" class="zone-picker__error" role="alert">
      <CircleAlert :size="14" aria-hidden="true" />
      <span>{{ error }}</span>
    </p>

    <UiDialog v-model:open="open" :title="label" description="Search by city, region or offset." size="sm">
      <div class="zone-search">
        <Search :size="16" class="zone-search__icon" aria-hidden="true" />
        <input
          v-model="query"
          class="zone-search__input"
          type="search"
          role="combobox"
          aria-label="Search time zones"
          aria-autocomplete="list"
          aria-expanded="true"
          :aria-controls="listId"
          :aria-activedescendant="shown.length > 0 ? optionId(active) : undefined"
          autocomplete="off"
          spellcheck="false"
          placeholder="e.g. Oslo, New York, +05:30"
          data-autofocus
          @keydown="onKeydown"
        />
      </div>
      <ul :id="listId" ref="listEl" role="listbox" class="zone-list" :aria-label="`${label} results`">
        <li
          v-for="(option, index) in shown"
          :id="optionId(index)"
          :key="option.zone"
          role="option"
          class="zone-option"
          :class="{ 'is-active': index === active, 'is-selected': option.zone === selected }"
          :aria-selected="option.zone === selected"
          @pointermove="active = index"
          @click="pick(option)"
        >
          <span class="zone-option__label">{{ option.label }}</span>
          <span v-if="option.zone === deviceZone" class="zone-option__tag">This device</span>
          <Check v-if="option.zone === selected" :size="16" class="zone-option__check" aria-hidden="true" />
        </li>
        <li v-if="shown.length === 0" class="zone-list__empty" role="presentation">No time zone matches “{{ query.trim() }}”.</li>
      </ul>
      <p class="zone-list__count" aria-live="polite">
        <template v-if="moreCount > 0">Showing {{ shown.length }} of {{ matches.length }}. Keep typing to narrow it down.</template>
        <template v-else-if="query.trim()">{{ matches.length === 1 ? "1 match" : `${matches.length} matches` }}</template>
      </p>
      <template #footer="{ close }">
        <UiButton variant="ghost" @click="close('button')">Cancel</UiButton>
      </template>
    </UiDialog>
  </div>
</template>

<style scoped>
.zone-picker {
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
  min-width: 0;
}
.zone-picker__label {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
}
.zone-picker__field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: var(--control-h-md);
  padding: 0 var(--space-3);
  border: 1px solid var(--border-input);
  border-radius: var(--radius-md);
  background-color: var(--bg-input);
  font: inherit;
  font-size: var(--input-font-size);
  color: var(--text-primary);
  text-align: start;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease-standard);
}
.zone-picker__field:hover:not(:disabled) {
  border-color: var(--border-input-hover);
}
.zone-picker__field:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}
.zone-picker__field:disabled {
  color: var(--text-disabled);
  cursor: not-allowed;
}
.has-error .zone-picker__field {
  border-color: var(--danger);
}
.zone-picker__icon,
.zone-picker__chevron {
  flex-shrink: 0;
  color: var(--text-tertiary);
}
.zone-picker__value {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.zone-picker__hint {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
.zone-picker__error {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--danger-text);
}

.zone-search {
  position: relative;
  display: flex;
  align-items: center;
}
.zone-search__icon {
  position: absolute;
  left: var(--space-3);
  color: var(--text-tertiary);
  pointer-events: none;
}
.zone-search__input {
  width: 100%;
  min-height: var(--control-h-md);
  padding: 0 var(--space-3) 0 calc(var(--space-3) + 16px + var(--space-2));
  border: 1px solid var(--border-input);
  border-radius: var(--radius-md);
  background-color: var(--bg-input);
  font: inherit;
  font-size: var(--input-font-size);
  color: var(--text-primary);
}
.zone-search__input:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}
.zone-list {
  display: flex;
  flex-direction: column;
  max-height: min(360px, 50vh);
  margin-top: var(--space-3);
  padding: var(--space-1);
  overflow-y: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}
.zone-option {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 40px;
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  color: var(--text-primary);
  cursor: pointer;
}
.zone-option.is-active {
  background-color: var(--bg-subtle);
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
.zone-option.is-selected {
  font-weight: var(--fw-medium);
}
.zone-option__label {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
.zone-option__tag {
  flex-shrink: 0;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
.zone-option__check {
  flex-shrink: 0;
  color: var(--accent-text);
}
.zone-list__empty {
  padding: var(--space-3) var(--space-2);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-tertiary);
}
.zone-list__count {
  min-height: var(--lh-12);
  margin-top: var(--space-2);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
</style>
