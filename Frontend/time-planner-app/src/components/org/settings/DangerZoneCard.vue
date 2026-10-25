<script setup lang="ts">
/**
 * DangerZoneCard — the owner's irreversible actions:
 * - Transfer ownership to an active admin (I become an admin). Without admins it is disabled:
 *   "Make someone an admin first." (with a link to Members).
 * - Delete the organization after typing its name: its schedule, board, invitations and join codes
 *   go with it.
 * Props:
 *   orgId: string
 *   orgName: string
 *   admins: Membership[] — active admins (transfer targets)
 *   adminsLoading?: boolean
 * Emits: deleted() — the organization is gone (the parent leaves its pages)
 */
import { computed, ref, watch } from "vue";
import { ArrowRightLeft, Trash2 } from "lucide-vue-next";
import { UiButton, UiCard, UiDialog, UiInput, UiSelect, type SelectOption } from "@/components/ui";
import { orgService } from "@/services/orgService";
import { sessionBound } from "@/stores/authStore";
import { useOrgMembersStore } from "@/stores/orgMembersStore";
import { useOrgStore } from "@/stores/orgStore";
import { useUIStore } from "@/stores/uiStore";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import { orgPagePath } from "@/components/shell/navItems";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import type { Membership } from "@/types/org";

const props = withDefaults(
  defineProps<{ orgId: string; orgName: string; admins: Membership[]; adminsLoading?: boolean }>(),
  { adminsLoading: false }
);
const emit = defineEmits<{ deleted: [] }>();

const perms = useOrgPermissions();
const membersStore = useOrgMembersStore();
const orgStore = useOrgStore();
const uiStore = useUIStore();

// --- Transfer --------------------------------------------------------------------------------
const target = ref<string | null>(null);
const transferring = ref(false);
const transferError = ref("");

const adminOptions = computed<SelectOption<string>[]>(() =>
  props.admins.map((m) => ({ value: m.userId, label: m.displayName === m.userEmail ? m.userEmail : `${m.displayName} (${m.userEmail})` }))
);
watch(
  () => props.admins.map((m) => m.userId).join(","),
  () => {
    if (target.value && !props.admins.some((m) => m.userId === target.value)) target.value = null;
    if (!target.value && props.admins.length === 1) target.value = props.admins[0]!.userId;
  },
  { immediate: true }
);

const transferPermission = computed(() => perms.can("org.transferOwnership", { activeAdminCount: props.admins.length }));
const membersLink = computed(() => orgPagePath(props.orgId, "members"));

async function transfer(): Promise<void> {
  const member = props.admins.find((m) => m.userId === target.value);
  if (!member || transferring.value) return;
  const confirmed = await uiStore.confirm(
    `Make ${member.displayName} the owner of ${props.orgName}?`,
    `You'll become an admin. Only the owner can delete ${props.orgName}, replace the join codes or transfer ownership again.`,
    { confirmText: "Transfer ownership", tone: "danger" }
  );
  if (!confirmed) return;
  transferring.value = true;
  transferError.value = "";
  try {
    await membersStore.transferOwnership(props.orgId, member.userId, perms.meId.value);
    uiStore.showToast(`${member.displayName} now owns ${props.orgName}. You're an admin.`, "success", 6000);
  } catch (error) {
    if (isSessionChangedError(error)) return;
    transferError.value = apiErrorMessage(error, "Couldn't transfer ownership.");
  } finally {
    transferring.value = false;
  }
}

// --- Delete ----------------------------------------------------------------------------------
const deleteOpen = ref(false);
const typed = ref("");
const deleting = ref(false);
const deleteError = ref("");
const nameMatches = computed(() => typed.value.trim() === props.orgName.trim());

function openDelete(): void {
  typed.value = "";
  deleteError.value = "";
  deleteOpen.value = true;
}

async function confirmDelete(): Promise<void> {
  if (deleting.value) return;
  if (!nameMatches.value) {
    deleteError.value = `Type ${props.orgName} exactly to confirm.`;
    return;
  }
  deleting.value = true;
  deleteError.value = "";
  try {
    // Through orgStore.runExit: the live "deleted" event may beat this answer (no second toast).
    await orgStore.runExit(props.orgId, () => sessionBound(() => orgService.deleteOrganization(props.orgId)));
    deleteOpen.value = false;
    emit("deleted");
  } catch (error) {
    if (isSessionChangedError(error)) return;
    deleteError.value = apiErrorMessage(error, "Couldn't delete the organization.");
  } finally {
    deleting.value = false;
  }
}
</script>

<template>
  <UiCard title="Danger zone" padding="lg" class="danger-card">
    <div class="danger-row">
      <div class="danger-row__text">
        <p class="danger-row__title">Transfer ownership</p>
        <p class="danger-row__hint">
          The new owner must be an admin. You'll stay in {{ orgName }} as an admin.
        </p>
      </div>
      <div class="danger-row__control">
        <template v-if="admins.length > 0">
          <UiSelect
            v-model="target"
            label="New owner"
            hide-label
            :options="adminOptions"
            placeholder="Choose an admin"
            class="danger-row__select"
          />
          <UiButton variant="secondary" :loading="transferring" :disabled="!target" @click="transfer">
            <template #leading><ArrowRightLeft :size="16" /></template>
            Transfer
          </UiButton>
        </template>
        <template v-else-if="!adminsLoading">
          <p class="danger-row__hint">
            {{ transferPermission.allowed ? "" : transferPermission.reason }}
            <RouterLink :to="membersLink" class="danger-row__link">Go to Members</RouterLink>
          </p>
        </template>
      </div>
      <p v-if="transferError" class="danger-row__error" role="alert">{{ transferError }}</p>
    </div>

    <div class="danger-row">
      <div class="danger-row__text">
        <p class="danger-row__title">Delete {{ orgName }}</p>
        <p class="danger-row__hint">
          Deletes its schedule, board, invitations and join codes for everyone. This can't be undone.
        </p>
      </div>
      <div class="danger-row__control">
        <UiButton variant="danger" @click="openDelete">
          <template #leading><Trash2 :size="16" /></template>
          Delete organization…
        </UiButton>
      </div>
    </div>

    <UiDialog
      v-model:open="deleteOpen"
      :title="`Delete ${orgName}?`"
      description="Everyone loses access at once. Its tasks, board, invitations and join codes are deleted. This can't be undone."
      size="sm"
      role="alertdialog"
    >
      <form id="delete-org-form" class="delete-form" novalidate @submit.prevent="confirmDelete">
        <UiInput
          v-model="typed"
          :label="`Type ${orgName} to confirm`"
          name="confirmName"
          autocomplete="off"
          spellcheck="false"
          data-autofocus
          :error="deleteError || undefined"
          @input="deleteError = ''"
        />
      </form>
      <template #footer="{ close }">
        <UiButton variant="ghost" @click="close('button')">Cancel</UiButton>
        <UiButton type="submit" form="delete-org-form" variant="danger" :loading="deleting" :disabled="!nameMatches">
          Delete organization
        </UiButton>
      </template>
    </UiDialog>
  </UiCard>
</template>

<style scoped>
.danger-card {
  border-color: var(--danger-border);
}
.danger-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
  padding: var(--space-4) 0;
  border-top: 1px solid var(--border-subtle);
}
.danger-row:first-child {
  padding-top: 0;
  border-top: none;
}
.danger-row:last-of-type {
  padding-bottom: 0;
}
.danger-row__text {
  flex: 1 1 260px;
  min-width: 0;
}
.danger-row__title {
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
}
.danger-row__hint {
  margin-top: var(--space-0-5);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.danger-row__control {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  min-width: 0;
}
.danger-row__select {
  min-width: 200px;
}
.danger-row__link {
  font-weight: var(--fw-medium);
  color: var(--accent-text);
}
.danger-row__error {
  flex-basis: 100%;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--danger-text);
}
.delete-form {
  display: flex;
  flex-direction: column;
}
@media (max-width: 559.98px) {
  .danger-row__control,
  .danger-row__select {
    width: 100%;
  }
}
</style>
