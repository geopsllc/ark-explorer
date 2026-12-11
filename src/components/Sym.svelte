<script lang="ts">
  import { SYMBOL, TOKEN } from "../lib/site";
</script>

<!-- The currency sign (TɌ, testnet ROOT) in ice blue, the size of the number it follows. -->
<span class="sym" title={TOKEN}>{SYMBOL}</span>

<style>
  .sym {
    font-size: 1em;
    font-weight: inherit;
    color: var(--accent);
    /* the only gap between a number and its glyph: the same everywhere and scales with the type */
    margin-left: 0.2em;
  }
</style>
