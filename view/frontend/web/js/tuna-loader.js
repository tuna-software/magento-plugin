/**
 * Tuna Payment Library Loader
 * Carrega exclusivamente o SDK Tuna V2 oficial e expõe window.Tuna.
 */
(function() {
    'use strict';

    var tunaV2Url = 'https://storage.googleapis.com/tuna-statics/tuna-v2.js';

    if (window.Tuna && typeof window.Tuna === 'function') {
        return;
    }

    if (window.TunaV2Loading) {
        return;
    }

    window.TunaV2Loading = true;

    var originalDefine = typeof define !== 'undefined' && define.amd ? define : null;
    var tunaModule = null;

    window.define = function() {
        var name = typeof arguments[0] === 'string' ? arguments[0] : '';
        var factory = arguments[arguments.length - 1];
        if (name === 'Tuna' || name.toLowerCase().indexOf('tuna') !== -1) {
            tunaModule = typeof factory === 'function' ? factory() : factory;
            if (typeof tunaModule === 'function') {
                window.Tuna = tunaModule;
            }
        }
        if (originalDefine) {
            return originalDefine.apply(window, arguments);
        }
    };

    if (originalDefine) {
        window.define.amd = originalDefine.amd;
    }

    var script = document.createElement('script');
    script.type = 'text/javascript';
    script.src = tunaV2Url;
    script.async = false;
    script.defer = false;

    script.onload = function() {
        if (originalDefine) {
            window.define = originalDefine;
        } else {
            delete window.define;
        }

        if (typeof window.Tuna === 'function') {
            window.TunaV2Loaded = true;
        } else if (typeof tunaModule === 'function') {
            window.Tuna = tunaModule;
            window.TunaV2Loaded = true;
        }
    };

    script.onerror = function() {
        if (originalDefine) {
            window.define = originalDefine;
        }
        window.TunaV2Loading = false;
        console.error('[TunaLoader] Falha ao carregar TunaJS V2:', tunaV2Url);
    };

    if (document.head && document.head.firstChild) {
        document.head.insertBefore(script, document.head.firstChild);
    } else if (document.head) {
        document.head.appendChild(script);
    } else {
        document.body.insertBefore(script, document.body.firstChild);
    }
})();
