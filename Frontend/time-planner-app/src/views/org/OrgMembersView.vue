<script setup lang="ts">
/**
 * OrgMembersView — /orgs/:orgId/members. Everyone sees the active members (name, email, role,
 * status message). Owner/Admin also see former members (Active | Former filter), the row menus
 * (role, transfer, remove — from can()), the invite card with pending invitations, and the join
 * codes (the owner can replace them). Rendered inside OrgLayout, so the membership is confirmed.
 */
import { computed, nextTick, ref, watch } from "vue";
import { Users } from "lucide-vue-next";
import { UiEmptyState, UiErrorState, UiPageHeader, UiSegmentedControl, type SegmentOption } from "@/components/ui";
import MemberList from "@/components/org/members/MemberList.vue";
import RemoveMemberDialog from "@/components/org/members/RemoveMemberDialog.vue";
import InviteCard from "@/components/org/members/InviteCard.vue";
import JoinCodesCard from "@/components/org/members/JoinCodesCard.vue";
import { useWorkspace } from "@/components/shell/useWorkspace";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import { useOrgMembersStore } from "@/stores/orgMembersStore";
import { useUIStore } from "@/stores/uiStore";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import { pluralize } from "@/lib/format";
import type { AssignableRole, Membership } from "@/types/org";

const { org, orgId } = useWorkspace();
const perms = useOrgPermissions();
const store = useOrgMembersStore();
const uiStore = useUIStore();

const orgName = computed(() => org.value?.name ?? "this organization");
/** Owner/Admin: the server lists every status, and the management cards apply. */
const manages = computed(() => perms.allowed("invitations.manage"));
const seesCodes = computed(() => perms.allowed("org.viewCodes"));
const canRegenerate = computed(() => perms.allowed("org.regenerateCodes"));

const isThisOrg = computed(() => !!orgId.value && store.orgId?.toLowerCase() === orgId.value.toLowerCase());
const active = computed(() => (isThisOrg.value ? store.activeMembers : []));
const former = computed(() => (isThisOrg.value ? store.formerMembers : []));

function load(): void {
  if (orgId.value) void store.load(orgId.value, { manage: manages.value });
}
// Again when my role changes (a promotion brings the invitations and codes).
watch([orgId, manages], load, { immediate: true });

// --- Filter (O/A) ----------------------------------------------------------------------------
type Filter = "active" | "former";
const filter = ref<Filter>("active");
const filterOptions = computed<SegmentOption<Filter>[]>(() => [
  { value: "active", label: `Active (${active.value.length})` },
  { value: "former", label: `Former (${former.value.length})` },
]);
watch(manages, (canSeeFormer) => {
  if (!canSeeFormer) filter.value = "active";
});
const shown = computed(() => (filter.value === "former" ? former.value : active.value));

const showSkeleton = computed(() => !store.loaded || !isThisOrg.value);
const subtitle = computed(() =>
  store.loaded && isThisOrg.value ? `${orgName.value} · ${pluralize(active.value.length, "active member")}` : orgName.value
);

// --- Row actions -----------------------------------------------------------------------------
const busyUserId = ref<string | null>(null);
const listHeading = ref<HTMLElement | null>(null);

async function changeRole(member: Membership, role: AssignableRole): Promise<void> {
  if (!orgId.value || busyUserId.value) return;
  busyUserId.value = member.userId;
  try {
    await store.changeRole(orgId.value, member.userId, role);
    uiStore.showToast(`${member.displayName} is now ${role === "Admin" ? "an admin" : "a member"}.`, "success");
  } catch (error) {
    if (isSessionChangedError(error)) return;
    uiStore.showToast(apiErrorMessage(error, "Couldn't change the role."), "error");
  } finally {
    busyUserId.value = null;
  }
}

async function transfer(member: Membership): Promise<void> {
  if (!orgId.value || busyUserId.value) return;
  const confirmed = await uiStore.confirm(
    `Make ${member.displayName} the owner of ${orgName.value}?`,
    `You'll become an admin. Only the owner can delete ${orgName.value}, replace the join codes or transfer ownership again.`,
    { confirmText: "Transfer ownership", tone: "danger" }
  );
  if (!confirmed || !orgId.value) return;
  busyUserId.value = member.userId;
  try {
    await store.transferOwnership(orgId.value, member.userId, perms.meId.value);
    uiStore.showToast(`${member.displayName} now owns ${orgName.value}. You're an admin.`, "success", 6000);
    // The new owner's row has no menu any more (focus was on its trigger): start again from the list.
    await nextTick();
    listHeading.value?.focus();
  } catch (error) {
    if (isSessionChangedError(error)) return;
    uiStore.showToast(apiErrorMessage(error, "Couldn't transfer ownership."), "error");
  } finally {
    busyUserId.value = null;
  }
}

const removeOpen = ref(false);
const removeTarget = ref<Membership | null>(null);
const removeError = ref("");
const removing = ref(false);

function askRemove(member: Membership): void {
  removeTarget.value = member;
  removeError.value = "";
  removeOpen.value = true;
}

async function confirmRemove(options: { hardDeleteTasks: boolean }): Promise<void> {
  const member = removeTarget.value;
  if (!orgId.value || !member || removing.value) return;
  removing.value = true;
  removeError.value = "";
  busyUserId.value = member.userId;
  try {
    await store.removeMember(orgId.value, member.userId, options);
    removeOpen.value = false;
    uiStore.showToast(
      options.hardDeleteTasks
        ? `Removed ${member.displayName} from ${orgName.value} and deleted their tasks.`
        : `Removed ${member.displayName} from ${orgName.value}.`,
      "success"
    );
    // Their row (and the menu that opened the dialog) is gone: start again from the list.
    await nextTick();
    listHeading.value?.focus();
  } catch (error) {
    if (isSessionChangedError(error)) return;
    removeError.value = apiErrorMessage(error, "Couldn't remove them.");
  } finally {
    removing.value = false;
    busyUserId.value = null;
  }
}
</script>

<template>
  <div class="org-page">
    <UiPageHeader title="Members" :subtitle="subtitle" />

    <section class="members" aria-labelledby="members-title">
      <div class="members__head">
        <h2 id="members-title" ref="listHeading" class="members__title" tabindex="-1">
          {{ filter === "former" ? "Former members" : "People" }}
        </h2>
        <UiSegmentedControl
          v-if="manages && store.loaded"
          v-model="filter"
          :options="filterOptions"
          aria-label="Show members"
          size="sm"
        />
      </div>

      <UiErrorState
        v-if="store.error && !store.loaded"
        size="sm"
        title="Couldn't load the members"
        :description="store.error"
        :retrying="store.isLoading"
        @retry="load"
      />
      <MemberList v-else-if="showSkeleton" :members="[]" :me-id="perms.meId.value" :org-name="orgName" loading />
      <UiEmptyState
        v-else-if="shown.length === 0"
        size="sm"
        :heading-level="3"
        :icon="Users"
        :title="filter === 'former' ? 'No former members' : 'No members yet'"
        :description="filter === 'former' ? 'People who leave or are removed show up here.' : undefined"
      />
      <MemberList
        v-else
        :members="shown"
        :me-id="perms.meId.value"
        :org-name="orgName"
        :busy-user-id="busyUserId"
        @change-role="changeRole"
        @transfer="transfer"
        @remove="askRemove"
      />
      <p v-if="!manages && store.loaded" class="members__note">
        Owners and admins manage roles and invitations.
      </p>
    </section>

    <InviteCard
      v-if="manages && orgId"
      :org-id="orgId"
      :org-name="orgName"
      :invitations="isThisOrg ? store.invitations : []"
      :loading="store.isLoading"
      :error="store.invitationsError"
      @retry="load"
    />

    <JoinCodesCard
      v-if="seesCodes && orgId"
      :org-id="orgId"
      :org-name="orgName"
      :codes="isThisOrg ? store.codes : null"
      :can-regenerate="canRegenerate"
      :loading="store.isLoading"
      :error="store.codesError"
      @retry="load"
    />

    <RemoveMemberDialog
      v-model:open="removeOpen"
      :member="removeTarget"
      :org-name="orgName"
      :busy="removing"
      :error="removeError || undefined"
      @confirm="confirmRemove"
    />
  </div>
</template>

<style scoped>
.org-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: var(--content-medium);
  margin: 0 auto;
  padding: var(--space-8) var(--space-6) var(--space-12);
}
@media (max-width: 767.98px) {
  .org-page {
    gap: var(--space-5);
    padding: var(--space-5) var(--space-4) var(--space-10);
  }
}

.members {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.members__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
  min-height: var(--control-h-md);
}
.members__title {
  font-size: var(--fs-15);
  line-height: var(--lh-15);
  font-weight: var(--fw-semibold);
  color: var(--text-primary);
}
.members__title:focus {
  outline: none;
}
.members__title:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}
.members__note {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
</style>
