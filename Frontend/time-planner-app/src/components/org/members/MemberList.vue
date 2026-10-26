<script setup lang="ts">
/**
 * MemberList — the organization's members: rows on wider screens, cards on phones (same markup,
 * the layout changes at the card's width). Each row: initials, name ("you" for me), email, role,
 * status (former members), status message, and a row menu whose items come from can():
 * make admin / make member, transfer ownership (Owner → an admin), remove. An item the viewer can
 * never use is left out; one that is only unavailable now is disabled with the reason
 * (e.g. "Only the owner can remove an admin."). Rows without any item have no menu.
 * Props:
 *   members: Membership[] — in display order
 *   meId: string | null
 *   orgName: string
 *   loading?: boolean — skeleton rows
 *   busyUserId?: string | null — a change for this member is running (dims its row)
 * Emits: change-role(member, role), transfer(member), remove(member)
 */
import { computed } from "vue";
import { ArrowRightLeft, Crown, Ellipsis, ShieldCheck, ShieldOff, UserMinus } from "lucide-vue-next";
import { UiBadge, UiIconButton, UiMenu, UiSkeleton, type MenuItem } from "@/components/ui";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import type { AssignableRole, Membership } from "@/types/org";

const props = withDefaults(
  defineProps<{
    members: Membership[];
    meId: string | null;
    orgName: string;
    loading?: boolean;
    busyUserId?: string | null;
  }>(),
  { loading: false, busyUserId: null }
);

const emit = defineEmits<{
  "change-role": [member: Membership, role: AssignableRole];
  transfer: [member: Membership];
  remove: [member: Membership];
}>();

const perms = useOrgPermissions();

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();
const isMe = (member: Membership) => sameId(member.userId, props.meId);

function initials(member: Membership): string {
  const source = (member.displayName || member.userEmail).replace(/@.*/, "").trim();
  const words = source.split(/[\s._-]+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]![0], words[words.length - 1]![0]] : Array.from(words[0] ?? "?").slice(0, 2);
  return letters.join("").toUpperCase();
}

const roleTone = (member: Membership) => (member.role === "Member" ? "neutral" : "accent");
const statusLabel = (member: Membership) => (member.status === "Left" ? "Left" : member.status === "Removed" ? "Removed" : "");

function menuItems(member: Membership): MenuItem[] {
  if (member.status !== "Active" || isMe(member)) return [];
  const target = { userId: member.userId, role: member.role, status: member.status };
  const items: MenuItem[] = [];

  const newRole: AssignableRole = member.role === "Admin" ? "Member" : "Admin";
  const role = perms.can("member.changeRole", { target, newRole });
  if (role.allowed || !role.hidden) {
    items.push({
      id: "role",
      label: newRole === "Admin" ? "Make admin" : "Make member",
      icon: newRole === "Admin" ? ShieldCheck : ShieldOff,
      disabled: !role.allowed,
      description: role.allowed ? undefined : role.reason,
      onSelect: () => emit("change-role", member, newRole),
    });
  }

  const transfer = perms.can("org.transferOwnership", { target });
  if (transfer.allowed || !transfer.hidden) {
    items.push({
      id: "transfer",
      label: "Transfer ownership…",
      icon: ArrowRightLeft,
      disabled: !transfer.allowed,
      description: transfer.allowed ? undefined : transfer.reason,
      onSelect: () => emit("transfer", member),
    });
  }

  const remove = perms.can("member.remove", { target });
  if (remove.allowed || !remove.hidden) {
    items.push({
      id: "remove",
      label: `Remove from ${props.orgName}…`,
      icon: UserMinus,
      danger: true,
      disabled: !remove.allowed,
      description: remove.allowed ? undefined : remove.reason,
      onSelect: () => emit("remove", member),
    });
  }
  return items;
}

const rows = computed(() =>
  props.members.map((member) => ({ member, me: isMe(member), items: menuItems(member), status: statusLabel(member) }))
);
</script>

<template>
  <div class="member-list" :aria-busy="loading || undefined">
    <ul v-if="loading" role="list" class="member-list__list" aria-hidden="true">
      <li v-for="n in 4" :key="n" class="member">
        <UiSkeleton :width="36" :height="36" radius="9999px" />
        <span class="member__who">
          <UiSkeleton width="40%" :height="14" />
          <UiSkeleton width="60%" :height="12" />
        </span>
      </li>
    </ul>

    <ul v-else role="list" class="member-list__list">
      <li
        v-for="row in rows"
        :key="row.member.userId"
        class="member"
        :class="{ 'is-former': row.member.status !== 'Active', 'is-busy': busyUserId === row.member.userId }"
      >
        <span class="member__avatar" aria-hidden="true">{{ initials(row.member) }}</span>

        <span class="member__who">
          <span class="member__name">
            {{ row.member.displayName }}<span v-if="row.me" class="member__you"> (you)</span>
          </span>
          <span v-if="row.member.displayName !== row.member.userEmail" class="member__email">{{ row.member.userEmail }}</span>
          <span v-if="row.member.statusMessage" class="member__message">
            <span class="sr-only">Status: </span>{{ row.member.statusMessage }}
          </span>
        </span>

        <span class="member__badges">
          <UiBadge :tone="roleTone(row.member)">
            <Crown v-if="row.member.role === 'Owner'" :size="12" aria-hidden="true" class="member__crown" />
            {{ row.member.role }}
          </UiBadge>
          <UiBadge v-if="row.status" tone="warning">{{ row.status }}</UiBadge>
        </span>

        <span class="member__menu">
          <UiMenu v-if="row.items.length > 0" :items="row.items" placement="bottom-end">
            <template #trigger="{ toggle, triggerProps }">
              <UiIconButton
                :label="`Actions for ${row.member.displayName}`"
                :tooltip="false"
                v-bind="triggerProps"
                @click="toggle"
              >
                <Ellipsis :size="16" />
              </UiIconButton>
            </template>
          </UiMenu>
        </span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.member-list {
  container-type: inline-size;
}
.member-list__list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background-color: var(--bg-surface);
}

.member {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr) auto 40px;
  grid-template-areas: "avatar who badges menu";
  align-items: center;
  column-gap: var(--space-3);
  min-height: 60px;
  padding: var(--space-3) var(--space-4);
  border-top: 1px solid var(--border-subtle);
  transition: opacity var(--dur-fast) var(--ease-standard);
}
.member:first-child {
  border-top: none;
}
.member.is-busy {
  opacity: 0.6;
}

.member__avatar {
  grid-area: avatar;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: var(--radius-full);
  background-color: var(--bg-subtle);
  font-size: var(--fs-12);
  line-height: 1;
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
  color: var(--text-secondary);
}
.is-former .member__avatar {
  background-color: var(--bg-inset);
  color: var(--text-tertiary);
}

.member__who {
  grid-area: who;
  display: flex;
  flex-direction: column;
  gap: var(--space-0-5);
  min-width: 0;
}
.member__name {
  overflow: hidden;
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.member__you {
  font-weight: var(--fw-regular);
  color: var(--text-tertiary);
}
.member__email {
  overflow: hidden;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.member__message {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-tertiary);
  overflow-wrap: anywhere;
}

.member__badges {
  grid-area: badges;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-1-5);
}
.member__crown {
  margin-right: 2px;
}

.member__menu {
  grid-area: menu;
  display: flex;
  justify-content: flex-end;
}

/* Phones: one card per member; name and badges stack, the menu stays top right. */
@container (max-width: 519.98px) {
  .member-list__list {
    gap: var(--space-2);
    border: none;
    background-color: transparent;
  }
  .member,
  .member:first-child {
    border: 1px solid var(--border-default);
    border-radius: var(--radius-lg);
    background-color: var(--bg-surface);
  }
  .member {
    grid-template-columns: 36px minmax(0, 1fr) 40px;
    grid-template-areas:
      "avatar who menu"
      "avatar badges menu";
    align-items: start;
    row-gap: var(--space-2);
  }
  .member__badges {
    justify-content: flex-start;
  }
  .member__menu {
    align-self: start;
  }
}
</style>
