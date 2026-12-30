<!-- LANG-MATCH — the suggestion line of the local-model card, for the language
     the card is showing. What to say is decided in lib/model-offer.ts.
     The third answer, 'no-model', has no button and is not drawn here: it
     stands in the red strip above (LocalModelCard.vue), in place of the
     sentence that tells the reader to download one. -->
<script setup lang="ts">
import { computed } from 'vue';
import { S } from '../../lib/strings';
import { SETTINGS_MSG } from '../../lib/strings/settings';
import { acceptSuggestedModel, modelStore } from '../../lib/model-client';
import { declineModelOffer, modelOfferFor } from '../../lib/model-offer';
import { formatMbCoarse } from '../../lib/model-status';
import { statedLanguageName } from '../../lib/spoken-langs';

const props = defineProps<{ language: string }>();

const offer = computed(() => {
  const o = modelOfferFor(modelStore.status, props.language);
  return o?.kind === 'no-model' ? null : o;
});
const size = computed(() =>
  offer.value === null || offer.value.pack.bytes_total === null
    ? S.model_total_unknown
    : formatMbCoarse(offer.value.pack.bytes_total),
);
const sentence = computed(() => {
  const o = offer.value;
  const lang = statedLanguageName(props.language);
  if (o === null) return '';
  if (o.kind === 'missing') return SETTINGS_MSG.modelOfferMissing(lang, size.value);
  return o.installed ? SETTINGS_MSG.modelOfferBetterReady(lang) : SETTINGS_MSG.modelOfferBetter(lang, size.value);
});
/** One download at a time on this machine: the button stands down like the ones
 *  in the rows below, with the same reason. */
const otherBusy = computed(() => (modelStore.status?.busy_model_id ?? null) !== null);
const locked = computed(() => modelStore.busy !== '' || otherBusy.value);

function accept(): void {
  const o = offer.value;
  if (o === null) return;
  void acceptSuggestedModel(o.pack.model_id, props.language);
}
function keep(): void {
  const o = offer.value;
  if (o?.kind === 'better') declineModelOffer(props.language, o.pack.model_id);
}
</script>

<template>
  <div v-if="offer !== null" class="model-offer" role="status" data-testid="model-offer">
    <p class="mo-say">{{ sentence }}</p>
    <div class="mo-acts">
      <button class="btn pri sm" type="button" data-testid="model-offer-accept"
              :disabled="locked" :title="otherBusy ? S.model_busy_other : ''" @click="accept">
        {{ modelStore.busy === 'download' && modelStore.busyActionModelId === offer.pack.model_id
          ? S.model_starting
          : offer.kind === 'better' && offer.installed ? S.model_use : S.stt_setup_download }}
      </button>
      <button v-if="offer.kind === 'better'" class="btn ghost sm" type="button" data-testid="model-offer-keep" @click="keep">
        {{ S.model_offer_keep }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.model-offer { background: var(--brand-soft); border: 1px solid var(--line); border-radius: var(--r12);
  padding: 10px 12px; margin-bottom: 10px; }
.mo-say { font-size: 12px; line-height: 1.6; color: var(--t1); margin: 0; }
.mo-acts { margin-top: 8px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
</style>
