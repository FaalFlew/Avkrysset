<script setup lang="ts">
/**
 * OrgSettingsView — /orgs/:orgId/settings:
 * - Organization: name + time zone (Owner/Admin edit; members read them);
 * - Your membership: status message, Leave (disabled for the owner: "Transfer ownership first.");
 * - Danger zone (owner): transfer ownership to an admin, delete the organization (type its name).
 * After leaving or deleting: the org is dropped locally, the page goes to /orgs with a toast and
 * focus lands on that page's heading.
 */
import { computed, nextTick, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { UiPageHeader } from "@/components/ui";
import OrgDetailsCard from "@/components/org/settings/OrgDetailsCard.vue";
import MyMembershipCard from "@/components/org/settings/MyMembershipCard.vue";
import DangerZoneCard from "@/components/org/settings/DangerZoneCard.vue";
import { useWorkspace } from "@/components/shell/useWorkspace";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import { useOrgStore } from "@/stores/orgStore";
import { useOrgMembersStore } from "@/stores/orgMembersStore";
import { useUIStore } from "@/stores/uiStore";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import { ORGS_PATH } from "@/lib/orgAccess";

const router = useRouter();
const { org, orgId } = useWorkspace();
const perms = useOrgPermissions();
const orgStore = useOrgStore();
const membersStore = useOrgMembersStore();
const uiStore = useUIStore();

const orgName = computed(() => org.value?.name ?? "this organization");
const isOwner = computed(() => perms.allowed("org.delete"));
const canEdit = computed(() => perms.allowed("org.edit"));

// The owner's transfer needs the active admins.
watch(
  [orgId, isOwner],
  ([id, owner]) => {
    if (id && owner) void membersStore.load(id, { manage: true });
  },
  { immediate: true }
);
// After a transfer the danger zone (which had focus) is gone: put focus on the page heading.
watch(isOwner, async (owner, wasOwner) => {
  if (owner || !wasOwner) return;
  await nextTick();
  const active = document.activeElement;
  if (active && active !== document.body && active.isConnected) return;
  document.querySelector<HTMLElement>("[data-page-heading]")?.focus({ preventScroll: true });
});
const admins = computed(() =>
  orgId.value && membersStore.orgId?.toLowerCase() === orgId.value.toLowerCase() ? membersStore.activeAdmins : []
);

/** Leave the org's pages for /orgs and put focus on its heading. */
async function goToOrgs(message: string): Promise<void> {
  uiStore.showToast(message, "success");
  await router.push(ORGS_PATH).catch(() => undefined);
  await nextTick();
  window.requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-page-heading]")?.focus({ preventScroll: true }));
}

const leaving = ref(false);

async function leave(): Promise<void> {
  const id = orgId.value;
  if (!id || leaving.value) return;
  const name = orgName.value;
  const confirmed = await uiStore.confirm(
    `Leave ${name}?`,
    `You'll lose access to ${name}'s schedule, board and analytics. To come back you need a new invitation or a join code.`,
    { confirmText: "Leave", tone: "danger" }
  );
  if (!confirmed) return;
  leaving.value = true;
  try {
    await orgStore.leave(id);
    membersStore.reset();
    await goToOrgs(`You left ${name}.`);
  } catch (error) {
    if (isSessionChangedError(error)) return;
    uiStore.showToast(apiErrorMessage(error, `Couldn't leave ${name}.`), "error");
  } finally {
    leaving.value = false;
  }
}

async function onDeleted(): Promise<void> {
  const id = orgId.value;
  const name = orgName.value;
  if (id) orgStore.removeLocal(id);
  membersStore.reset();
  await goToOrgs(`Deleted ${name}.`);
}
</script>

<template>
  <div class="org-page">
    <UiPageHeader title="Settings" :subtitle="orgName" />

    <OrgDetailsCard v-if="org" :org="org" :can-edit="canEdit" />

    <MyMembershipCard v-if="orgId" :key="orgId" :org-id="orgId" :org-name="orgName" :leaving="leaving" @leave="leave" />

    <DangerZoneCard
      v-if="isOwner && orgId"
      :org-id="orgId"
      :org-name="orgName"
      :admins="admins"
      :admins-loading="!membersStore.loaded"
      @deleted="onDeleted"
    />
  </div>
</template>

<style scoped>
.org-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  width: 100%;
  max-width: var(--content-narrow);
  margin: 0 auto;
  padding: var(--space-8) var(--space-6) var(--space-12);
}
.org-page > :first-child {
  margin-bottom: var(--space-2);
}
@media (max-width: 767.98px) {
  .org-page {
    padding: var(--space-5) var(--space-4) var(--space-10);
  }
}
</style>
