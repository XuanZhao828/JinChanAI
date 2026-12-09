/** Deployment branding, loaded through the same browser module loader as DSH. */
window.__ModuleLoader__.load({
  id: 'jinchan-brand',
  factory: require => {
    const { createElement } = require('react');
    const productName = '金蝉AI平台';
    const upstreamName = 'DeepSeek Harness';

    const replaceProduct = (title, from, to) =>
      title === from || title.endsWith(` — ${from}`)
        ? title.slice(0, -from.length) + to
        : title;

    function BrandName() {
      return createElement('span', { style: { whiteSpace: 'nowrap' } }, productName);
    }

    function EmptyBrandMark() {
      return createElement('span', { 'data-jinchan-hidden-mark': '', hidden: true });
    }

    function EmptyHero() {
      return createElement('span', { 'data-jinchan-hidden-hero': '', hidden: true });
    }

    function apply(ctx) {
      if (window.__JINCHAN_FRONTEND__ === 'admin') {
        return;
      }
      ctx.slots.inject('sidebar.brand.name', () =>
        ctx.slots.register({ name: 'sidebar.brand.name', priority: -100 }, BrandName));
      ctx.slots.inject('sidebar.brand.mark', () =>
        ctx.slots.register({ name: 'sidebar.brand.mark', priority: -100 }, EmptyBrandMark));
      ctx.slots.inject('conversation.hero.brand.mark', () =>
        ctx.slots.register({ name: 'conversation.hero.brand.mark' }, EmptyHero));

      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.plugin = 'jinchan-brand';
        // The current shell exposes the hero mark, but not the whole headline,
        // as a slot. Its marker identifies only that header's enclosing shell.
        style.textContent = `
          [data-slot="conversation.hero.frame"] { display: none; }
          [class$="_brandMark"]:has([data-jinchan-hidden-mark]),
          [class$="_railMark"]:has([data-jinchan-hidden-mark]) { display: none; }
          button:has([data-jinchan-hidden-mark]) [class$="_panelIcon"] { display: inline !important; }
          [data-composer-seat] [class$="_root"]:has(> [class$="_stack"] [data-jinchan-hidden-hero]) { display: none; }
        `;
        document.head.appendChild(style);
        return () => style.remove();
      });

      ctx.effect(() => {
        const titleElement = document.querySelector('title');
        if (!titleElement) return;
        // The packaged layout has a build-time title constant. Adapt its title
        // updates here while retaining each conversation's own title prefix.
        const update = () => {
          const next = replaceProduct(document.title, upstreamName, productName);
          if (next !== document.title) document.title = next;
        };
        update();
        const observer = new MutationObserver(update);
        observer.observe(titleElement, { childList: true, subtree: true, characterData: true });
        return () => {
          observer.disconnect();
          document.title = replaceProduct(document.title, productName, upstreamName);
        };
      });
    }

    return { inject: ['slots', 'theme'], apply };
  },
});
