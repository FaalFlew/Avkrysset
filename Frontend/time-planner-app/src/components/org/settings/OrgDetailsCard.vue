<script setup lang="ts">
/**
 * OrgDetailsCard — the organization's name and time zone. Owner/Admin edit them (the zone picker
 * searches every zone the browser knows); members see them read-only. The zone decides how org
 * analytics and reports count days and weeks; schedules keep showing everyone's own time.
 * Props:
 *   org: Organization
 *   canEdit: boolean
 */
import { computed, ref, watch } from "vue";
import { Check } from "lucide-vue-next";
import { UiButton, UiCard, UiInput } from "@/components/ui";
import ZonePicker from "./ZonePicker.vue";
import { orgService } from "@/services/orgService";
import { sessionBound } from "@/stores/authStore";
import { useOrgStore } from "@/stores/orgStore";
import { useUIStore } from "@/stores/uiStore";
import { apiErrorMessage, httpStatus, isSessionChangedError } from "@/lib/apiErrors";
import { formatZoneLabel } from "@/lib/datetime";
import { currentZoneName } from "@/lib/zoneNames";
import type { Organization } from "@/types/org";

const NAME_MAX = 150;

const props = defineProps<{ org: Organization; canEdit: boolean }>();

const orgStore = useOrgStore();
const uiStore = useUIStore();

const name = ref(props.org.name);
const zone = ref(props.org.timeZoneId);
const nameError = ref("");
const formError = ref("");
const saving = ref(false);
const justSaved = ref(false);

// Someone else (another tab, later a live update) changed it: follow unless I'm editing.
watch(
  () => [props.org.name, props.org.timeZoneId] as const,
  ([newName, newZone], [oldName, oldZone]) => {
    if (name.value === oldName) name.value = newName;
    if (zone.value === oldZone) zone.value = newZone;
  }
);

const trimmed = computed(() => name.value.trim());
const dirty = computed(() => trimmed.value !== props.org.name || zone.value !== props.org.timeZoneId);
const zoneLabel = computed(() => formatZoneLabel(currentZoneName(props.org.timeZoneId)));

function edited(): void {
  nameError.value = "";
  formError.value = "";
  justSaved.value = false;
}
watch(zone, edited);

async function save(): Promise<void> {
  if (saving.value || !dirty.value) return;
  edited();
  if (!trimmed.value) {
    nameError.value = "Give the organization a name.";
    return;
  }
  if (trimmed.value.length > NAME_MAX) {
    nameError.value = `Use at most ${NAME_MAX} characters.`;
    return;
  }
  saving.value = true;
  const orgId = props.org.id;
  try {
    await sessionBound(() => orgService.updateOrganization(orgId, { name: trimmed.value, timeZoneId: zone.value }));
    const current = orgStore.orgById(orgId);
    if (current) orgStore.upsertLocal({ ...current, name: trimmed.value, timeZoneId: zone.value });
    name.value = trimmed.value;
    justSaved.value = true;
    uiStore.announce("Organization saved.");
  } catch (error) {
    if (isSessionChangedError(error)) return;
    const message = apiErrorMessage(error, "Couldn't save the organization.");
    if (httpStatus(error) === 409) nameError.value = message;
    else formError.value = message;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <UiCard title="Organization" padding="lg">
    <form v-if="canEdit" class="details-form" novalidate @submit.prevent="save">
      <UiInput
        v-model="name"
        label="Name"
        name="organizationName"
        autocomplete="organization"
        :maxlength="NAME_MAX"
        required
        :error="nameError || undefined"
        @input="edited"
      />
      <ZonePicker
        v-model="zone"
        label="Time zone"
        hint="Analytics and reports count days and weeks in this zone. Schedules always show each person's own time."
      />
      <p v-if="formError" class="details-form__error" role="alert">{{ formError }}</p>
      <div class="details-form__actions">
        <UiButton type="submit" variant="primary" :loading="saving" :disabled="!dirty">Save</UiButton>
        <p v-if="justSaved && !dirty" class="details-form__saved"><Check :size="16" aria-hidden="true" />Saved</p>
      </div>
    </form>

    <template v-else>
      <dl class="details">
        <div class="details__row">
          <dt>Name</dt>
          <dd>{{ org.name }}</dd>
        </div>
        <div class="details__row">
          <dt>Time zone</dt>
          <dd>{{ zoneLabel }}</dd>
        </div>
      </dl>
      <p class="details__note">Only the owner and admins can change these. Analytics count days and weeks in this time zone.</p>
    </template>
  </UiCard>
</template>

<style scoped>
.details-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.details-form__actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.details-form__saved {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--success-text);
}
.details-form__error {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--danger-text);
}
.details {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: 0;
}
.details__row {
  display: flex;
  flex-direction: column;
  gap: var(--space-0-5);
}
.details__row dt {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  font-weight: var(--fw-medium);
  color: var(--text-tertiary);
}
.details__row dd {
  margin: 0;
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.details__note {
  margin-top: var(--space-3);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
</style>
