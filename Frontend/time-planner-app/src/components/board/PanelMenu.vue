<script setup lang="ts">
/**
 * PanelMenu — the "⋯" menu of a board panel (owners and admins): Rename… and Delete panel….
 * The parent opens the rename dialog / asks for the delete confirmation.
 * Props: panelName (for the accessible label), issueCount (the delete item says what goes with it)
 * Emits: rename(), delete()
 */
import { computed } from "vue";
import { Ellipsis, Pencil, Trash2 } from "lucide-vue-next";
import UiIconButton from "@/components/ui/UiIconButton.vue";
import UiMenu from "@/components/ui/UiMenu.vue";
import type { MenuItem } from "@/components/ui/types";

const props = defineProps<{ panelName: string; issueCount: number }>();
const emit = defineEmits<{ rename: []; delete: [] }>();

const items = computed<MenuItem[]>(() => [
  { id: "rename", label: "Rename…", icon: Pencil, onSelect: () => emit("rename") },
  {
    id: "delete",
    label: "Delete panel…",
    icon: Trash2,
    danger: true,
    description:
      props.issueCount === 0 ? undefined : `With its ${props.issueCount === 1 ? "issue" : `${props.issueCount} issues`}`,
    onSelect: () => emit("delete"),
  },
]);
</script>

<template>
  <UiMenu :items="items" placement="bottom-end">
    <template #trigger="{ toggle, triggerProps }">
      <UiIconButton :label="`Panel actions for ${panelName}`" size="sm" :tooltip="false" v-bind="triggerProps" @click="toggle">
        <Ellipsis :size="16" />
      </UiIconButton>
    </template>
  </UiMenu>
</template>
