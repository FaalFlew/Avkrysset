<script setup lang="ts">
/**
 * RemoveMemberDialog — confirm removing a member, optionally with their tasks in the org.
 * "Also delete their tasks in Acme" → hardDeleteTasks: tasks only they are assigned to are deleted;
 * tasks shared with others stay and just drop them as an assignee.
 * Props:
 *   open: boolean (v-model:open)
 *   member: Membership | null
 *   orgName: string
 *   busy?: boolean — the request is running
 *   error?: string — the server's refusal, shown inline
 * Emits: confirm({ hardDeleteTasks })
 */
import { ref, watch } from "vue";
import { CircleAlert } from "lucide-vue-next";
import { UiButton, UiDialog } from "@/components/ui";
import type { Membership } from "@/types/org";

const open = defineModel<boolean>("open", { required: true });
const props = withDefaults(
  defineProps<{ member: Membership | null; orgName: string; busy?: boolean; error?: string }>(),
  { busy: false, error: undefined }
);
const emit = defineEmits<{ confirm: [options: { hardDeleteTasks: boolean }] }>();

const deleteTasks = ref(false);
watch(open, (isOpen) => {
  if (isOpen) deleteTasks.value = false;
});

const name = () => props.member?.displayName ?? "this member";
</script>

<template>
  <UiDialog
    v-model:open="open"
    :title="`Remove ${name()} from ${orgName}?`"
    :description="`They lose access to ${orgName} right away. They can join again with a code or an invitation.`"
    size="sm"
    role="alertdialog"
  >
    <form id="remove-member-form" class="remove-dialog" @submit.prevent="emit('confirm', { hardDeleteTasks: deleteTasks })">
      <label class="remove-dialog__option">
        <input v-model="deleteTasks" type="checkbox" class="remove-dialog__checkbox" name="hardDeleteTasks" />
        <span class="remove-dialog__text">
          <span class="remove-dialog__label">Also delete their tasks in {{ orgName }}</span>
          <span class="remove-dialog__hint">
            Tasks only {{ name() }} is assigned to are deleted. Tasks shared with others stay; {{ name() }} is just
            taken off them.
          </span>
        </span>
      </label>
      <p v-if="!deleteTasks" class="remove-dialog__note">Their tasks stay in the schedule and in analytics.</p>
      <p v-if="error" class="remove-dialog__error" role="alert">
        <CircleAlert :size="14" aria-hidden="true" />
        <span>{{ error }}</span>
      </p>
    </form>
    <template #footer="{ close }">
      <UiButton variant="ghost" @click="close('button')">Cancel</UiButton>
      <UiButton type="submit" form="remove-member-form" variant="danger" :loading="busy">
        {{ deleteTasks ? "Remove and delete tasks" : "Remove" }}
      </UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.remove-dialog {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.remove-dialog__option {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2-5);
  min-height: 44px;
  padding: var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ease-standard);
}
.remove-dialog__option:hover {
  background-color: var(--bg-subtle);
}
.remove-dialog__option:focus-within {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}
.remove-dialog__checkbox {
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  margin: 1px 0 0;
  accent-color: var(--danger);
  cursor: inherit;
}
.remove-dialog__checkbox:focus-visible {
  outline: none;
}
.remove-dialog__text {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}
.remove-dialog__label {
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
}
.remove-dialog__hint,
.remove-dialog__note {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.remove-dialog__error {
  display: flex;
  align-items: flex-start;
  gap: var(--space-1-5);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--danger-text);
}
.remove-dialog__error :deep(svg) {
  flex-shrink: 0;
  margin-top: 2px;
}
</style>
