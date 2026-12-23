define([], function () {
    'use strict';

    if (typeof window.Tuna !== 'function') {
        throw new Error('TunaJS V2 não foi carregado pelo loader global.');
    }

    return window.Tuna;
});