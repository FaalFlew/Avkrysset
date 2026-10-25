<script setup lang="ts">
/**
 * JoinCodesCard — the organization's join codes (Owner/Admin, Q8): the member code and the admin
 * code, each with Copy and its expiry ("expires in 6 days", the exact time on hover). The owner can
 * replace both with new codes valid for 1, 7 or 30 days (the old ones stop working at once).
 * Props:
 *   orgId: string
 *   orgName: string
 *   codes: JoinCodes | null
 *   canRegenerate: boolean — the viewer is the owner
 *   loading?: boolean
 *   error?: string | null
 * Emits: retry()
 */
import { computed, ref } from "vue";
import { Copy, KeyRound, RefreshCw } from "lucide-vue-next";
import { UiBadge, UiButton, UiCard, UiIconButton, UiMenu, UiSkeleton, type MenuItem } from "@/components/ui";
import { useOrgMembersStore } from "@/stores/orgMembersStore";
import { useUIStore } from "@/stores/uiStore";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import { formatDateTime, formatRelativeToNow, minutesUntil } from "@/lib/datetime";
import { useNow } from "@/composables/useClock";
import type { JoinCodes } from "@/types/org";

const props = withDefaults(
  defineProps<{
    orgId: string;
    orgName: string;
    codes: JoinCodes | null;
    canRegenerate: boolean;
    loading?: boolean;
    error?: string | null;
  }>(),
  { loading: false, error: null }
);
const emit = defineEmits<{ retry: [] }>();

const store = useOrgMembersStore();
const uiStore = useUIStore();
const now = useNow();

interface CodeRow {
  id: "member" | "admin";
  label: string;
  hint: string;
  code: string;
  expiry: string;
}

const rows = computed<CodeRow[]>(() => {
  const c = props.codes;
  if (!c) return [];
  return [
    { id: "member", label: "Member code", hint: "Joins as a member", code: c.memberJoinCode, expiry: c.memberJoinCodeExpiryUtc },
    { id: "admin", label: "Admin code", hint: "Joins as an admin — share it carefully", code: c.adminJoinCode, expiry: c.adminJoinCodeExpiryUtc },
  ];
});

const isExpired = (row: CodeRow) => {
  void now.value;
  return !!row.expiry && minutesUntil(row.expiry) <= 0;
};
const expiryText = (row: CodeRow) => {
  void now.value; // re-render as time passes
  if (!row.expiry) return "";
  return isExpired(row) ? `expired ${formatRelativeToNow(row.expiry)}` : `expires ${formatRelativeToNow(row.expiry)}`;
};

async function copy(row: CodeRow): Promise<void> {
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
    await navigator.clipboard.writeText(row.code);
    uiStore.showToast(`Copied the ${row.id} code.`, "success", 2500);
  } catch {
    uiStore.showToast("Couldn't copy. Select the code and copy it yourself.", "error");
  }
}

const regenerating = ref(false);

async function regenerate(days: number): Promise<void> {
  if (regenerating.value) return;
  const confirmed = await uiStore.confirm(
    "Replace the join codes?",
    `New member and admin codes will work for ${days === 1 ? "1 day" : `${days} days`}. The current codes stop working right away; people who already joined stay in ${props.orgName}.`,
    { confirmText: "Replace codes", tone: "danger" }
  );
  if (!confirmed) return;
  regenerating.value = true;
  try {
    await store.regenerateCodes(props.orgId, days);
    uiStore.showToast("New join codes are ready.", "success");
  } catch (error) {
    if (isSessionChangedError(error)) return;
    uiStore.showToast(apiErrorMessage(error, "Couldn't replace the join codes."), "error");
  } finally {
    regenerating.value = false;
  }
}

const regenerateItems = computed<MenuItem[]>(() =>
  [1, 7, 30].map((days) => ({
    id: `days-${days}`,
    label: days === 1 ? "Valid for 1 day" : `Valid for ${days} days`,
    group: "New codes",
    onSelect: () => void regenerate(days),
  }))
);
</script>

<template>
  <UiCard title="Join codes" caption="Anyone with a code can join until it expires." padding="lg" class="codes-card">
    <template v-if="canRegenerate && codes" #actions>
      <UiMenu :items="regenerateItems" placement="bottom-end">
        <template #trigger="{ toggle, triggerProps }">
          <UiButton size="sm" variant="secondary" :loading="regenerating" v-bind="triggerProps" @click="toggle">
            <template #leading><RefreshCw :size="14" /></template>
            New codes
          </UiButton>
        </template>
      </UiMenu>
    </template>

    <div v-if="loading && !codes" class="codes" aria-busy="true">
      <span class="sr-only" role="status">Loading join codes…</span>
      <div v-for="n in 2" :key="n" class="code">
        <UiSkeleton width="30%" :height="12" />
        <UiSkeleton width="50%" :height="24" />
      </div>
    </div>
    <div v-else-if="!codes" class="codes__state" role="alert">
      <span>{{ error ?? "Couldn't load the join codes." }}</span>
      <UiButton size="sm" variant="ghost" @click="emit('retry')">Try again</UiButton>
    </div>
    <dl v-else class="codes">
      <div v-for="row in rows" :key="row.id" class="code">
        <dt class="code__label">
          <KeyRound :size="14" aria-hidden="true" />
          {{ row.label }}
          <span class="code__hint">{{ row.hint }}</span>
        </dt>
        <dd class="code__value">
          <span class="code__text" :class="{ 'is-expired': isExpired(row) }">{{ row.code }}</span>
          <UiIconButton :label="`Copy the ${row.id} code`" variant="secondary" @click="copy(row)">
            <Copy :size="16" />
          </UiIconButton>
        </dd>
        <dd class="code__expiry">
          <UiBadge v-if="isExpired(row)" tone="warning">Expired</UiBadge>
          <time :datetime="row.expiry" :title="row.expiry ? formatDateTime(row.expiry) : undefined">{{ expiryText(row) }}</time>
        </dd>
      </div>
    </dl>
    <p v-if="codes && !canRegenerate" class="codes__note">Only the owner can replace the codes.</p>
  </UiCard>
</template>

<style scoped>
.codes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-4);
  margin: 0;
}
@media (max-width: 559.98px) {
  .codes {
    grid-template-columns: minmax(0, 1fr);
  }
}
.code {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background-color: var(--bg-inset);
}
.code__label {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-1);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
}
.code__label :deep(svg) {
  color: var(--text-tertiary);
}
/* The hint gets its own line, so it never wraps under the label with a stray separator. */
.code__hint {
  flex-basis: 100%;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  font-weight: var(--fw-regular);
  color: var(--text-tertiary);
}
.code__value {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin: 0;
}
.code__text {
  font-family: var(--font-mono);
  font-size: var(--fs-20);
  line-height: var(--lh-20);
  font-weight: var(--fw-semibold);
  letter-spacing: 0.12em;
  color: var(--text-primary);
  user-select: all;
  overflow-wrap: anywhere;
}
.code__text.is-expired {
  color: var(--text-tertiary);
  text-decoration: line-through;
}
.code__expiry {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-secondary);
}
.codes__state {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.codes__note {
  margin-top: var(--space-3);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
</style>
