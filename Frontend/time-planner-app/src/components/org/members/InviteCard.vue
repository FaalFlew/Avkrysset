<script setup lang="ts">
/**
 * InviteCard — invite someone by email (as a member or an admin) and the pending invitations,
 * each with Withdraw. Owner/Admin only (the page decides). The server's refusal is shown inline
 * under the email field ("'x' already has a pending invitation to this organization.", "… is
 * already an active member …").
 * Props:
 *   orgId: string
 *   orgName: string
 *   invitations: Invitation[] — pending, newest first
 *   loading?: boolean — the list is loading the first time
 *   error?: string | null — the list couldn't be loaded
 * Emits: retry() — load the list again
 */
import { computed, nextTick, ref } from "vue";
import { MailPlus, Send } from "lucide-vue-next";
import { UiBadge, UiButton, UiCard, UiInput, UiSelect, UiSkeleton, type SelectOption } from "@/components/ui";
import { useOrgMembersStore } from "@/stores/orgMembersStore";
import { useUIStore } from "@/stores/uiStore";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import { formatDateTime, formatRelativeToNow, minutesUntil } from "@/lib/datetime";
import { useNow } from "@/composables/useClock";
import type { AssignableRole, Invitation } from "@/types/org";

const props = withDefaults(
  defineProps<{ orgId: string; orgName: string; invitations: Invitation[]; loading?: boolean; error?: string | null }>(),
  { loading: false, error: null }
);
const emit = defineEmits<{ retry: [] }>();

const store = useOrgMembersStore();
const uiStore = useUIStore();
const now = useNow();

const email = ref("");
const role = ref<AssignableRole>("Member");
const inviteError = ref("");
const inviting = ref(false);
const emailInput = ref<InstanceType<typeof UiInput> | null>(null);

const roleOptions: SelectOption<AssignableRole>[] = [
  { value: "Member", label: "Member" },
  { value: "Admin", label: "Admin" },
];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function submit(): Promise<void> {
  if (inviting.value) return;
  const address = email.value.trim();
  if (!EMAIL.test(address)) {
    inviteError.value = "Enter an email address, like name@example.com.";
    emailInput.value?.focus();
    return;
  }
  inviting.value = true;
  inviteError.value = "";
  try {
    const invitation = await store.invite(props.orgId, { email: address, role: role.value });
    email.value = "";
    uiStore.showToast(`Invited ${invitation.invitedUserEmail} to ${props.orgName}.`, "success");
    await nextTick();
    emailInput.value?.focus();
  } catch (error) {
    if (isSessionChangedError(error)) return;
    inviteError.value = apiErrorMessage(error, "Couldn't send the invitation.");
    emailInput.value?.focus();
  } finally {
    inviting.value = false;
  }
}

const withdrawing = ref<string | null>(null);

async function withdraw(invitation: Invitation): Promise<void> {
  if (withdrawing.value) return;
  withdrawing.value = invitation.id;
  try {
    await store.rescind(props.orgId, invitation.id);
    uiStore.showToast(`Withdrew the invitation to ${invitation.invitedUserEmail}.`, "info");
    await nextTick();
    emailInput.value?.focus();
  } catch (error) {
    if (isSessionChangedError(error)) return;
    uiStore.showToast(apiErrorMessage(error, "Couldn't withdraw the invitation."), "error");
  } finally {
    withdrawing.value = null;
  }
}

const roleText = (r: AssignableRole) => (r === "Admin" ? "Admin" : "Member");
/** "expires in 7 days"; one that ran out while the page was open: "expired 5 minutes ago". */
const expiry = (invitation: Invitation) => {
  void now.value; // re-render as time passes
  const verb = minutesUntil(invitation.expiryUtc) <= 0 ? "expired" : "expires";
  return `${verb} ${formatRelativeToNow(invitation.expiryUtc)}`;
};
const countLabel = computed(() => (props.invitations.length === 1 ? "1 pending" : `${props.invitations.length} pending`));
</script>

<template>
  <UiCard title="Invite people" caption="They get an email with a link to join." padding="lg" class="invite-card">
    <form class="invite-form" novalidate @submit.prevent="submit">
      <UiInput
        ref="emailInput"
        v-model="email"
        class="invite-form__email"
        type="email"
        label="Email"
        name="email"
        autocomplete="email"
        inputmode="email"
        placeholder="name@example.com"
        :error="inviteError || undefined"
        @input="inviteError = ''"
      >
        <template #leading><MailPlus :size="16" /></template>
      </UiInput>
      <UiSelect v-model="role" class="invite-form__role" label="Role" name="role" :options="roleOptions" />
      <UiButton type="submit" variant="primary" class="invite-form__submit" :loading="inviting">
        <template #leading><Send :size="16" /></template>
        Invite
      </UiButton>
    </form>

    <section class="pending" aria-labelledby="pending-title">
      <div class="pending__head">
        <h3 id="pending-title" class="pending__title">Pending invitations</h3>
        <span v-if="invitations.length > 0" class="pending__count">{{ countLabel }}</span>
      </div>

      <div v-if="loading && invitations.length === 0" class="pending__list" aria-busy="true">
        <span class="sr-only" role="status">Loading invitations…</span>
        <UiSkeleton width="60%" :height="14" />
        <UiSkeleton width="40%" :height="12" />
      </div>
      <div v-else-if="error && invitations.length === 0" class="pending__state" role="alert">
        <span>{{ error }}</span>
        <UiButton size="sm" variant="ghost" @click="emit('retry')">Try again</UiButton>
      </div>
      <p v-else-if="invitations.length === 0" class="pending__state">No pending invitations.</p>
      <ul v-else role="list" class="pending__list">
        <li v-for="invitation in invitations" :key="invitation.id" class="pending__item">
          <span class="pending__text">
            <span class="pending__email">{{ invitation.invitedUserEmail }}</span>
            <span class="pending__meta">
              <span v-if="invitation.invitedByDisplayName">Invited by {{ invitation.invitedByDisplayName }} · </span>
              <time :datetime="invitation.expiryUtc" :title="formatDateTime(invitation.expiryUtc)">
                {{ expiry(invitation) }}
              </time>
            </span>
          </span>
          <UiBadge :tone="invitation.role === 'Admin' ? 'accent' : 'neutral'">{{ roleText(invitation.role) }}</UiBadge>
          <UiButton
            size="sm"
            variant="ghost"
            :loading="withdrawing === invitation.id"
            :disabled="withdrawing !== null && withdrawing !== invitation.id"
            :aria-label="`Withdraw the invitation to ${invitation.invitedUserEmail}`"
            @click="withdraw(invitation)"
          >
            Withdraw
          </UiButton>
        </li>
      </ul>
    </section>
  </UiCard>
</template>

<style scoped>
.invite-card {
  container-type: inline-size;
}
.invite-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 140px auto;
  align-items: start;
  gap: var(--space-3);
}
/* The button lines up with the fields (their labels sit above). */
.invite-form__submit {
  margin-top: calc(var(--lh-13) + var(--space-1-5));
}
@container (max-width: 479.98px) {
  .invite-form {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .invite-form__email {
    grid-column: 1 / -1;
  }
  .invite-form__submit {
    margin-top: calc(var(--lh-13) + var(--space-1-5));
    width: 100%;
  }
}

.pending {
  margin-top: var(--space-5);
  padding-top: var(--space-4);
  border-top: 1px solid var(--border-subtle);
}
.pending__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}
.pending__title {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-semibold);
  color: var(--text-primary);
}
.pending__count {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
.pending__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.pending__item {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-height: 48px;
  padding: var(--space-1-5) 0;
  border-top: 1px solid var(--border-subtle);
}
.pending__item:first-child {
  border-top: none;
}
.pending__text {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: var(--space-0-5);
  min-width: 0;
}
.pending__email {
  overflow: hidden;
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  color: var(--text-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pending__meta {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
.pending__state {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
</style>
