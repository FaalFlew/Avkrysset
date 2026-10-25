<script setup lang="ts">
/**
 * PanelDialog — name a new panel or rename one (UiDialog, size sm).
 * The name is 1–100 characters and unique in the organization; the server's 409 text ("An issue
 * panel with the name 'X' already exists in this organization.") shows inline.
 * Props: open (v-model:open), panel?: { id, name } | null — set = rename
 * Emits: saved(panel: { id, name }) — after the server accepted it
 */
import { computed, ref, watch } from "vue";
import UiDialog from "@/components/ui/UiDialog.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiInput from "@/components/ui/UiInput.vue";
import { useIssueBoardStore } from "@/stores/issueBoardStore";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import { isMutationSlow } from "@/services/slowRequests";

const NAME_MAX = 100;

const props = withDefaults(defineProps<{ panel?: { id: string; name: string } | null }>(), { panel: null });
const open = defineModel<boolean>("open", { default: false });
const emit = defineEmits<{ saved: [panel: { id: string; name: string }] }>();

const store = useIssueBoardStore();
const name = ref("");
const error = ref("");
const saving = ref(false);
const isRename = computed(() => !!props.panel);

watch(open, (isOpen) => {
  if (!isOpen) return;
  name.value = props.panel?.name ?? "";
  error.value = "";
  saving.value = false;
});

async function submit(): Promise<void> {
  if (saving.value) return;
  const trimmed = name.value.trim();
  if (!trimmed) {
    error.value = "Give the panel a name.";
    return;
  }
  if (trimmed.length > NAME_MAX) {
    error.value = `Use at most ${NAME_MAX} characters.`;
    return;
  }
  if (props.panel && trimmed === props.panel.name) {
    open.value = false;
    return;
  }
  saving.value = true;
  error.value = "";
  try {
    let saved: { id: string; name: string };
    if (props.panel) {
      await store.renamePanel(props.panel.id, trimmed);
      saved = { id: props.panel.id, name: trimmed };
    } else {
      const created = await store.createPanel(trimmed);
      saved = { id: created.id, name: created.name };
    }
    // Close first: the dialog hands focus back to its opener as it closes, so the parent can
    // move focus (to the new panel) after its next tick.
    open.value = false;
    emit("saved", saved);
  } catch (e) {
    if (isSessionChangedError(e)) return;
    error.value = apiErrorMessage(e, isRename.value ? "Couldn't rename the panel." : "Couldn't create the panel.");
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <UiDialog
    v-model:open="open"
    :title="isRename ? 'Rename panel' : 'New panel'"
    :description="isRename ? undefined : 'Panels group issues, like “Backlog”, “This week” or “Bugs”.'"
    size="sm"
  >
    <form id="board-panel-form" class="panel-dialog" novalidate @submit.prevent="submit">
      <UiInput
        v-model="name"
        label="Name"
        name="panelName"
        autocomplete="off"
        :maxlength="NAME_MAX"
        required
        data-autofocus
        :error="error || undefined"
        @input="error = ''"
      />
    </form>
    <template #footer="{ close }">
      <UiButton variant="ghost" @click="close('button')">Cancel</UiButton>
      <UiButton type="submit" form="board-panel-form" variant="primary" :loading="saving">
        {{ saving && isMutationSlow ? "Waking up the server…" : isRename ? "Rename" : "Create panel" }}
      </UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.panel-dialog {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
</style>
