<script setup lang="ts">
/**
 * MyMembershipCard — my role, my status message in this organization (≤ 150 characters, shown on
 * the Members page; empty clears it) and Leave. The owner can't leave ("Transfer ownership
 * first."); leaving asks first, then the page goes to /orgs (the parent handles that).
 * Props:
 *   orgId: string
 *   orgName: string
 *   leaving?: boolean — the leave request is running
 * Emits: leave() — Leave was clicked (the parent confirms and leaves)
 */
import { computed, onMounted, ref, useId } from "vue";
import { Check, LogOut } from "lucide-vue-next";
import { UiBadge, UiButton, UiCard, UiInput, UiSkeleton } from "@/components/ui";
import { orgService } from "@/services/orgService";
import { sessionBound } from "@/stores/authStore";
import { useOrgMembersStore } from "@/stores/orgMembersStore";
import { useUIStore } from "@/stores/uiStore";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import type { Membership } from "@/types/org";

const STATUS_MAX = 150;

const props = withDefaults(defineProps<{ orgId: string; orgName: string; leaving?: boolean }>(), { leaving: false });
const emit = defineEmits<{ leave: [] }>();

const perms = useOrgPermissions();
const membersStore = useOrgMembersStore();
const uiStore = useUIStore();

const membership = ref<Membership | null>(null);
const loading = ref(true);
const status = ref("");
const statusError = ref("");
const saving = ref(false);
const justSaved = ref(false);

const saved = computed(() => membership.value?.statusMessage ?? "");
const trimmed = computed(() => status.value.trim());
const dirty = computed(() => !!membership.value && trimmed.value !== saved.value);
const leavePermission = computed(() => perms.can("org.leave"));

async function load(): Promise<void> {
  loading.value = true;
  try {
    const mine = await sessionBound(() => orgService.getMyMembership(props.orgId));
    membership.value = mine;
    status.value = mine.statusMessage ?? "";
  } catch (error) {
    if (isSessionChangedError(error)) return;
    // The form still works without the current message (it starts empty).
    membership.value = null;
    statusError.value = apiErrorMessage(error, "Couldn't load your status message.");
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function save(): Promise<void> {
  if (saving.value || !dirty.value) return;
  statusError.value = "";
  if (trimmed.value.length > STATUS_MAX) {
    statusError.value = `Use at most ${STATUS_MAX} characters.`;
    return;
  }
  saving.value = true;
  try {
    await membersStore.updateMyStatus(props.orgId, perms.meId.value, trimmed.value || null);
    if (membership.value) membership.value = { ...membership.value, statusMessage: trimmed.value || null };
    status.value = trimmed.value;
    justSaved.value = true;
    uiStore.announce(trimmed.value ? "Status message saved." : "Status message cleared.");
  } catch (error) {
    if (isSessionChangedError(error)) return;
    statusError.value = apiErrorMessage(error, "Couldn't save your status message.");
  } finally {
    saving.value = false;
  }
}

function onInput(): void {
  statusError.value = "";
  justSaved.value = false;
}

const remaining = computed(() => STATUS_MAX - status.value.length);
const leaveHintId = `leave-hint-${useId()}`;
</script>

<template>
  <UiCard title="Your membership" padding="lg">
    <template #actions>
      <UiBadge v-if="perms.role.value" :tone="perms.role.value === 'Member' ? 'neutral' : 'accent'">{{ perms.role.value }}</UiBadge>
    </template>

    <div v-if="loading" class="membership__loading" aria-busy="true">
      <span class="sr-only" role="status">Loading your membership…</span>
      <UiSkeleton width="30%" :height="14" />
      <UiSkeleton :height="36" radius="var(--radius-md)" />
    </div>
    <form v-else class="membership__form" novalidate @submit.prevent="save">
      <UiInput
        v-model="status"
        label="Status message"
        name="statusMessage"
        autocomplete="off"
        :maxlength="STATUS_MAX"
        placeholder="e.g. Out until Monday"
        :hint="remaining < 30 ? `${remaining} characters left.` : `Shown next to your name on the Members page of ${orgName}.`"
        :error="statusError || undefined"
        @input="onInput"
      />
      <div class="membership__actions">
        <UiButton type="submit" variant="primary" :loading="saving" :disabled="!dirty">Save</UiButton>
        <p v-if="justSaved && !dirty" class="membership__saved"><Check :size="16" aria-hidden="true" />Saved</p>
      </div>
    </form>

    <div class="membership__leave">
      <div class="membership__leave-text">
        <p class="membership__leave-title">Leave {{ orgName }}</p>
        <p :id="leaveHintId" class="membership__leave-hint">
          {{
            leavePermission.allowed
              ? "You lose access to its schedule, board and analytics. Your tasks in it stay."
              : leavePermission.reason
          }}
        </p>
      </div>
      <UiButton
        :variant="leavePermission.allowed ? 'danger-ghost' : 'secondary'"
        :disabled="!leavePermission.allowed"
        :loading="leaving"
        :aria-describedby="leaveHintId"
        @click="emit('leave')"
      >
        <template #leading><LogOut :size="16" /></template>
        Leave
      </UiButton>
    </div>
  </UiCard>
</template>

<style scoped>
.membership__loading,
.membership__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.membership__actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.membership__saved {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--success-text);
}
.membership__leave {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin-top: var(--space-5);
  padding-top: var(--space-4);
  border-top: 1px solid var(--border-subtle);
}
.membership__leave-text {
  flex: 1 1 240px;
  min-width: 0;
}
.membership__leave-title {
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
}
.membership__leave-hint {
  margin-top: var(--space-0-5);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
</style>
