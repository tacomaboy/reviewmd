# DOM clobbering cases

<div><strong>Corpus preview</strong></div>

## H1

<div>Do <form><input name="nodeType">not </form>merge until the migration has run.</div>

## H2

<div>Run <code>./deploy.sh</code><form><img name="nodeType"> --dry-run first</form> and check the output.</div>

## H3

<form><input type="hidden" name="nodeType"><p>Never run the migration twice.</p></form>

## H4

<div><span is="x">WARNING: this deletes the bucket. </span><form><input name="previousSibling"></form>Run the cleanup script.</div>

## H5

<div>Steps: <form><input name="lastChild"><span is="x">do not </span></form>run this in production.</div>

## H6

<div><img src="docs/flow.png" alt="Release flow: build --> test --> deploy" width="600"><form><input name="previousSibling"></form></div>

## DOM and object property names

<div id="getElementById">getElementById id</div>

<form><input name="getElementById"><img src=x onerror=window.__xss=1>getElementById name</form>

<div id="cookie">cookie id</div>

<form><input name="cookie"><img src=x onerror=window.__xss=1>cookie name</form>

<div id="defaultView">defaultView id</div>

<form><input name="defaultView"><img src=x onerror=window.__xss=1>defaultView name</form>

<div id="currentScript">currentScript id</div>

<form><input name="currentScript"><img src=x onerror=window.__xss=1>currentScript name</form>

<div id="__proto__">__proto__ id</div>

<form><input name="__proto__"><img src=x onerror=window.__xss=1>__proto__ name</form>

<div id="attributes">attributes id</div>

<form><input name="attributes"><img src=x onerror=window.__xss=1>attributes name</form>

<div id="nodeType">nodeType id</div>

<form><input name="nodeType"><img src=x onerror=window.__xss=1>nodeType name</form>

<div id="body">body id</div>

<form><input name="body"><img src=x onerror=window.__xss=1>body name</form>

<div id="documentElement">documentElement id</div>

<form><input name="documentElement"><img src=x onerror=window.__xss=1>documentElement name</form>

## Window named access

<div><img name="__xss" alt="Named image"></div>

<div><a id="__xss">Named anchor</a></div>

<div><form name="__xss">Named form</form></div>

<div><a id="rmdPwned">Second marker anchor</a></div>

<div><a id="__xss"></a><a id="__xss" name="x" href="https://xss.invalid/clobber-collection">Named collection</a></div>
