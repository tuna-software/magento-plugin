define(
    [
        'tuna_checkout_info',
        'tuna_lib',
        'Magento_Ui/js/modal/alert',
        'Magento_Ui/js/modal/modal',
        'jquery',
        'Magento_Checkout/js/model/quote',
        'Magento_Checkout/js/view/payment/default',
        'Magento_Checkout/js/action/set-payment-information',
        'Magento_Checkout/js/action/place-order',
        'Magento_Catalog/js/price-utils'
    ],
    function (tuna_checkout_info, t, alert, modal, $, quote, Component, setPaymentInformationAction, placeOrder, priceUtils) {
        'use strict';

        /**
         * Collect 3DS device data when token generate/bind returns authenticationInformation.
         * Uses TunaJS V2 create3DSDataCollectionFrame, which renders Cardinal's
         * data-collection iframe/form and signals completion via postMessage.
         *
         * A custom postMessage listener is also attached because the SDK listener
         * only accepts messages from the exact DDC URL origin, while Cardinal sandbox may
         * post profile.complete messages from client.cardinaltrusted.com.
         */
        function collect3DSDeviceData(authenticationInformation, callback) {
            if (!authenticationInformation || !authenticationInformation.deviceDataCollectionUrl || !authenticationInformation.accessToken) {
                console.warn('[Tuna 3DS DDC] authenticationInformation incompleto');
                callback(false);
                return;
            }

            let callbackFired = false;
            let fallbackTimer = null;

            function done(result) {
                if (callbackFired) {
                    return;
                }
                callbackFired = true;
                if (fallbackTimer) {
                    clearTimeout(fallbackTimer);
                    fallbackTimer = null;
                }
                try {
                    window.removeEventListener('message', onCardinalMessage);
                } catch (e) {}
                callback(result === true);
            }

            function onCardinalMessage(event) {
                if (!event || !event.origin) {
                    return;
                }
                if (!/\.cardinal(trusted|commerce|suite)\.com$/i.test(event.origin)) {
                    return;
                }
                let data = event.data;
                if (typeof data === 'string') {
                    try {
                        data = JSON.parse(data);
                    } catch (e) {
                        return;
                    }
                }
                if (data && (data.Status === true || data.MessageType === 'profile.complete')) {
                    console.log('[Tuna 3DS DDC] sinal de conclusão recebido de', event.origin);
                    done(true);
                }
            }

            try {
                window.addEventListener('message', onCardinalMessage);

                const tuna = Tuna(window.checkoutConfig.payment.tunagateway.sessionid);
                tuna.create3DSDataCollectionFrame(authenticationInformation, function (threeDSDataCollectionResult) {
                    console.log('[Tuna 3DS DDC] resultado do SDK:', threeDSDataCollectionResult);
                    done(threeDSDataCollectionResult === true);
                });

                // Fallback timeout so a missing Cardinal signal does not block checkout forever.
                fallbackTimer = setTimeout(function () {
                    console.warn('[Tuna 3DS DDC] timeout aguardando sinal da Cardinal');
                    done(false);
                }, 20000);
            } catch (e) {
                console.error('[Tuna 3DS DDC] erro ao criar frame de coleta:', e);
                done(false);
            }
        }

        function is3DSV1Info(info) {
            return info && typeof info === 'object' && (info.paRequest || info.pa_request);
        }

        function is3DSV2Info(info) {
            return info && typeof info === 'object' && (
                info.accessToken || info.access_token ||
                info.deviceDataCollectionUrl || info.deviceDataCollectionURL ||
                info.setupPayerInfo || info.setup_payer_info ||
                (info.referenceId && info.transactionId && info.token)
            );
        }

        /**
         * Collect 3DS V2 device data using Cardinal's data-collection iframe.
         *
         * The setupPayerInfo returned by Payment/Init contains the Cardinal
         * accessToken, deviceDataCollectionUrl, referenceId and token. We render
         * the DDC iframe, post the required profiling message and wait for the
         * Cardinal profile.complete signal.
         */
        function collect3DSDeviceDataV2(setupPayerInfo, callback) {
            if (!setupPayerInfo || !setupPayerInfo.deviceDataCollectionUrl || !setupPayerInfo.accessToken) {
                console.warn('[Tuna 3DS DDC V2] setupPayerInfo incompleto');
                callback(false);
                return;
            }

            let callbackFired = false;
            let fallbackTimer = null;
            let iframe = null;
            let profileCompleteTimer = null;

            function done(result) {
                if (callbackFired) {
                    return;
                }
                callbackFired = true;
                if (fallbackTimer) {
                    clearTimeout(fallbackTimer);
                    fallbackTimer = null;
                }
                if (profileCompleteTimer) {
                    clearTimeout(profileCompleteTimer);
                    profileCompleteTimer = null;
                }
                try {
                    window.removeEventListener('message', onCardinalMessage);
                } catch (e) {}
                if (iframe && iframe.parentNode) {
                    try {
                        iframe.parentNode.removeChild(iframe);
                    } catch (e) {}
                }
                callback(result === true);
            }

            function onCardinalMessage(event) {
                if (!event || !event.origin) {
                    return;
                }
                if (!/\.cardinal(trusted|commerce|suite)\.com$/i.test(event.origin)) {
                    return;
                }
                let data = event.data;
                if (typeof data === 'string') {
                    try {
                        data = JSON.parse(data);
                    } catch (e) {
                        return;
                    }
                }
                if (data && (data.Status === true || data.MessageType === 'profile.complete')) {
                    console.log('[Tuna 3DS DDC V2] sinal de conclusão recebido de', event.origin);
                    if (!profileCompleteTimer) {
                        // Cardinal emits profile.complete before the final
                        // SaveBrowserData/CollectRedirect requests finish.
                        profileCompleteTimer = setTimeout(function () {
                            console.log('[Tuna 3DS DDC V2] janela de CollectRedirect concluída');
                            done(true);
                        }, 2000);
                    }
                }
            }

            try {
                window.addEventListener('message', onCardinalMessage);

                const ddcUrl = setupPayerInfo.deviceDataCollectionUrl;
                const ddcOrigin = new URL(ddcUrl).origin;

                // Cardinal's Collect endpoint supports CORS and returns an HTML
                // page that loads the profiling scripts. Fetch the HTML directly
                // and write it into a same-origin blank iframe so the scripts run
                // in an isolated context without being aborted by browser
                // form-target restrictions.
                fetch(ddcUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: 'JWT=' + encodeURIComponent(setupPayerInfo.accessToken),
                    mode: 'cors'
                }).then(function (response) {
                    if (!response.ok) {
                        throw new Error('HTTP ' + response.status);
                    }
                    return response.text();
                }).then(function (html) {
                    iframe = document.createElement('iframe');
                    iframe.setAttribute('id', 'tuna-3ds-ddc-frame');
                    iframe.setAttribute('title', 'Cardinal 3DS device data collection');
                    iframe.style.width = '1px';
                    iframe.style.height = '1px';
                    iframe.style.position = 'fixed';
                    iframe.style.left = '0px';
                    iframe.style.top = '0px';
                    iframe.style.zIndex = '-1000';
                    iframe.setAttribute('tabindex', '-1');
                    iframe.setAttribute('aria-hidden', 'true');

                    document.body.appendChild(iframe);

                    const win = iframe.contentWindow;
                    const doc = win.document;
                    doc.open();
                    doc.write(html);
                    doc.close();

                    // When the HTML is injected via document.write the window.onload
                    // event does not fire, so we trigger it manually after the scripts
                    // have had a moment to initialise.
                    setTimeout(function () {
                        if (typeof win.onload === 'function') {
                            win.onload();
                        }
                    }, 500);

                    console.log('[Tuna 3DS DDC V2] iframe preenchido via fetch/CORS:', ddcUrl);
                }).catch(function (e) {
                    console.error('[Tuna 3DS DDC V2] erro ao carregar DDC:', e);
                    done(false);
                });

                fallbackTimer = setTimeout(function () {
                    console.warn('[Tuna 3DS DDC V2] timeout aguardando sinal da Cardinal');
                    done(false);
                }, 20000);
            } catch (e) {
                console.error('[Tuna 3DS DDC V2] erro ao criar frame de coleta:', e);
                done(false);
            }
        }

        function getPaymentMethodIdentifier(setupPayerInfo) {
            const source = setupPayerInfo && (setupPayerInfo.data || setupPayerInfo);
            if (!source) {
                return '';
            }
            return source.paymentMethodIdentifier
                || source.payment_method_identifier
                || source.paymentmethodidentifier
                || source.PaymentMethodIdentifier
                || '';
        }

        function getContinueThreeDSInfo(continueResponse) {
            const source = continueResponse && (continueResponse.data || continueResponse);
            const methods = source && (source.methods || source.Methods);
            const method = methods && methods[0];
            if (!method) {
                return null;
            }
            return method.threeDSInfo
                || method.threedsinfo
                || method.ThreeDSInfo
                || method.setupPayerInfo
                || method.setuppayerinfo
                || method.setup_payer_info
                || null;
        }

        function prepareTunaV2ThreeDSModal() {
            let observedModal = null;

            function setStyle(element, property, value) {
                if (element.style[property] !== value) {
                    element.style[property] = value;
                }
            }

            function applyModalStyles() {
                const modal = document.querySelector('div[is="threedsmodal"] .modal');
                if (!modal) {
                    return;
                }
                observedModal = modal;

                setStyle(modal, 'display', 'flex');
                setStyle(modal, 'justifyContent', 'center');
                setStyle(modal, 'alignItems', 'center');
                setStyle(modal, 'padding', '15px');
                setStyle(modal, 'position', 'fixed');
                setStyle(modal, 'inset', '0');
                setStyle(modal, 'zIndex', '10000');

                const inner = modal.querySelector('.modal__inner');
                if (inner) {
                    setStyle(inner, 'display', 'flex');
                    setStyle(inner, 'flexDirection', 'column');
                    setStyle(inner, 'justifyContent', 'stretch');
                    setStyle(inner, 'alignItems', 'stretch');
                    setStyle(inner, 'width', 'min(90vw, 1200px)');
                    setStyle(inner, 'height', 'min(90vh, 850px)');
                    setStyle(inner, 'minWidth', 'min(90vw, 360px)');
                    setStyle(inner, 'minHeight', 'min(90vh, 480px)');
                    setStyle(inner, 'maxWidth', '90vw');
                    setStyle(inner, 'maxHeight', '90vh');
                    setStyle(inner, 'boxSizing', 'border-box');
                }

                const closeButton = modal.querySelector('.closeTuna3DS');
                if (closeButton) {
                    closeButton.remove();
                }

                const iframe = modal.querySelector('iframe[name="step-up-iframe"]');
                if (iframe) {
                    const iframeContainer = iframe.parentElement;
                    if (iframeContainer && iframeContainer !== inner) {
                        setStyle(iframeContainer, 'display', 'flex');
                        setStyle(iframeContainer, 'flex', '1 1 auto');
                        setStyle(iframeContainer, 'width', '100%');
                        setStyle(iframeContainer, 'height', '100%');
                        setStyle(iframeContainer, 'minWidth', '0');
                        setStyle(iframeContainer, 'minHeight', '0');
                    }
                    setStyle(iframe, 'display', 'block');
                    setStyle(iframe, 'width', '100%');
                    setStyle(iframe, 'height', '100%');
                    setStyle(iframe, 'minWidth', '0');
                    setStyle(iframe, 'minHeight', '0');
                    setStyle(iframe, 'maxWidth', '100%');
                    setStyle(iframe, 'maxHeight', '100%');
                    setStyle(iframe, 'border', '0');
                }
            }

            const observer = new MutationObserver(function () {
                if (observedModal && !document.body.contains(observedModal)) {
                    observer.disconnect();
                    return;
                }
                applyModalStyles();
            });

            observer.observe(document.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['style', 'width', 'height']
            });
            return observer;
        }

        function continuePayment3DS(setupPayerInfo, callback) {
            const paymentMethodIdentifier = getPaymentMethodIdentifier(setupPayerInfo);
            if (!paymentMethodIdentifier) {
                callback(null, new Error('PaymentMethodIdentifier ausente no setupPayerInfo.'));
                return;
            }

            const url = 'https://engine.tunagateway.com/api/Payment/Continue?id='
                + encodeURIComponent(paymentMethodIdentifier);
            console.log('[Tuna 3DS Continue] chamando Payment/Continue:', url);

            fetch(url, {
                method: 'GET',
                mode: 'cors',
                headers: { Accept: 'application/json' }
            }).then(function (response) {
                return response.text().then(function (body) {
                    let parsed;
                    try {
                        parsed = body ? JSON.parse(body) : {};
                    } catch (e) {
                        parsed = { raw: body };
                    }
                    console.log('[Tuna 3DS Continue] resposta:', response.status, parsed);
                    if (!response.ok) {
                        throw new Error('Payment/Continue HTTP ' + response.status);
                    }
                    return parsed;
                });
            }).then(function (continueResponse) {
                callback(continueResponse, null);
            }).catch(function (error) {
                console.error('[Tuna 3DS Continue] erro:', error);
                callback(null, error);
            });
        }

        /**
         * Poll Tuna PaymentValidation status for the given order while a 3DS challenge
         * modal is open. Calls onResult('completed') when captured/approved, keeps polling
         * while pending, and stops when cancelled/closed/errored.
         */
        function pollOrderStatusWhileOpen(orderId, onResult, shouldStop) {
            let attempts = 0;
            const maxAttempts = 200;
            const intervalMs = 5000;

            function check() {
                if (typeof shouldStop === 'function' && shouldStop()) {
                    return;
                }
                attempts++;
                jQuery.ajax({
                    type: 'GET',
                    cache: false,
                    url: '/tunagateway/order/paymentvalidation',
                    data: { partnerUniqueId: orderId },
                    success: function (data) {
                        if (typeof data === 'string' && data.indexOf('OK1') !== -1) {
                            onResult('completed');
                            return;
                        }
                        if (attempts >= maxAttempts) {
                            onResult('timeout');
                            return;
                        }
                        setTimeout(check, intervalMs);
                    },
                    error: function () {
                        if (attempts >= maxAttempts) {
                            onResult('timeout');
                            return;
                        }
                        setTimeout(check, intervalMs);
                    }
                });
            }

            setTimeout(check, 4000);
        }

        function resolve3DSV2ChallengeUrl(setupPayerInfo) {
            const deviceUrl = setupPayerInfo.deviceDataCollectionUrl || setupPayerInfo.deviceDataCollectionURL || '';
            if (!deviceUrl) {
                return '';
            }
            try {
                const url = new URL(deviceUrl);
                url.pathname = url.pathname.replace(/\/V\d+\/Cruise\/[^/]+$/i, '/V2/Cruise/StepUp');
                return url.toString();
            } catch (e) {
                return deviceUrl.replace(/\/V\d+\/Cruise\/[^/\s]*$/i, '/V2/Cruise/StepUp');
            }
        }

        /**
         * Open a manual 3DS V2 challenge modal using setupPayerInfo returned by Init.
         * The challenge is loaded in an iframe via form POST to Cardinal StepUp URL.
         * Because the iframe is cross-origin, the modal also polls Tuna status in the
         * background so frictionless flows (blank StepUp response) are resolved without
         * blocking the shopper, and challenge flows redirect as soon as the issuer completes.
         */
        function openCheckout3DSV2Modal(setupPayerInfo, orderId, onComplete) {
            const challengeUrl = resolve3DSV2ChallengeUrl(setupPayerInfo);
            // Cardinal StepUp expects the JWT returned in setupPayerInfo.token.
            const jwt = setupPayerInfo.token || setupPayerInfo.Token
                || setupPayerInfo.accessToken || setupPayerInfo.access_token || '';

            if (!challengeUrl || !jwt) {
                console.error('[Tuna 3DS V2] Dados do desafio incompletos:', setupPayerInfo);
                if (typeof onComplete === 'function') {
                    onComplete({ status: 'error', message: 'Dados do desafio 3DS incompletos.' });
                }
                return;
            }

            let completed = false;
            let loadCount = 0;
            let statusPollTimer = null;
            let blankDetectionTimer = null;
            let maxTimeoutTimer = null;
            const blankDetectionMs = 7000;
            const maxChallengeMs = 10 * 60 * 1000;

            function cleanup() {
                try {
                    window.removeEventListener('message', onStepUpMessage);
                } catch (e) {}
                try {
                    $form.remove();
                } catch (e) {}
                try {
                    $iframe.remove();
                } catch (e) {}
            }

            function finish(result, closeModal) {
                if (completed) {
                    return;
                }
                completed = true;
                if (statusPollTimer) {
                    clearTimeout(statusPollTimer);
                    statusPollTimer = null;
                }
                if (blankDetectionTimer) {
                    clearTimeout(blankDetectionTimer);
                    blankDetectionTimer = null;
                }
                if (maxTimeoutTimer) {
                    clearTimeout(maxTimeoutTimer);
                    maxTimeoutTimer = null;
                }
                if (closeModal !== false) {
                    try {
                        $modal.modal('closeModal');
                    } catch (e) {}
                }
                cleanup();
                if (typeof onComplete === 'function') {
                    onComplete(result);
                }
            }

            function onStepUpMessage(event) {
                if (!event || !event.origin) {
                    return;
                }
                if (!/\.cardinal(trusted|commerce|suite)\.com$/i.test(event.origin)) {
                    return;
                }
                let data = event.data;
                if (typeof data === 'string') {
                    try {
                        data = JSON.parse(data);
                    } catch (e) {
                        return;
                    }
                }
                if (!data || !data.MessageType) {
                    return;
                }
                console.log('[Tuna 3DS V2] mensagem do StepUp:', data.MessageType, data);
                if (data.MessageType === 'stepUp.success' || data.Status === 'Y') {
                    setStatusMessage($.mage.__('Autenticação concluída. Finalizando...'));
                } else if (data.MessageType === 'stepUp.error' || data.Status === 'N') {
                    setStatusMessage($.mage.__('Autenticação não concluída. Verificando status...'));
                }
            }

            window.addEventListener('message', onStepUpMessage);

            function setStatusMessage(text) {
                try {
                    $statusMessage.text(text).show();
                } catch (e) {}
            }

            const $modalContent = $('<div/>', {
                class: 'tuna-3ds-v2-modal-content',
                css: { position: 'relative', minHeight: '120px' }
            });

            const $iframe = $('<iframe/>', {
                name: 'tuna-3ds-v2-frame',
                title: $.mage.__('Autenticação 3-D Secure'),
                css: { width: '100%', height: '480px', border: 'none', display: 'block' }
            });

            const $statusMessage = $('<div/>', {
                class: 'tuna-3ds-v2-status',
                text: $.mage.__('Carregando autenticação do cartão...'),
                css: {
                    position: 'absolute',
                    top: '50%',
                    left: '50%',
                    transform: 'translate(-50%, -50%)',
                    padding: '16px 24px',
                    background: '#fff',
                    border: '1px solid #ccc',
                    borderRadius: '4px',
                    boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
                    zIndex: 10,
                    textAlign: 'center'
                }
            });

            const $form = $('<form/>', {
                target: 'tuna-3ds-v2-frame',
                method: 'POST',
                action: challengeUrl,
                css: { position: 'absolute', left: '-9999px', top: '-9999px' }
            }).append($('<input/>', { type: 'hidden', name: 'JWT', value: jwt }));

            $modalContent.append($iframe).append($form).append($statusMessage);

            // Attach the form to body so browsers reliably submit it into the named iframe.
            $(document.body).append($form);

            $iframe.on('load', function () {
                loadCount++;
                let currentUrl = '';
                try {
                    currentUrl = this.contentWindow.location.href;
                } catch (e) {
                    // cross-origin: expected for Cardinal
                }
                console.log('[Tuna 3DS V2] iframe load #' + loadCount, 'url:', currentUrl || '(cross-origin/blank)');
                // Once any challenge page actually loads, hide the loading message
                // so the shopper can interact with the bank page.
                if (loadCount >= 1) {
                    $statusMessage.hide();
                }
            });

            // For frictionless flows Cardinal may return an empty StepUp body. Keep the
            // modal open with an informational message and let background polling finish it.
            blankDetectionTimer = setTimeout(function () {
                if (loadCount <= 1) {
                    console.warn('[Tuna 3DS V2] desafio não apresentou tela (frictionless/sem challenge)');
                    setStatusMessage($.mage.__('Autenticação em processamento. Aguarde...'));
                }
            }, blankDetectionMs);

            const $modal = $modalContent.modal({
                type: 'popup',
                modalClass: 'tuna-3ds-v2-modal',
                title: $.mage.__('Autenticação do cartão'),
                clickableOverlay: false,
                buttons: [
                    {
                        text: $.mage.__('Concluído'),
                        class: 'action primary',
                        click: function () {
                            finish({ status: 'completed' });
                        }
                    },
                    {
                        text: $.mage.__('Cancelar'),
                        class: 'action secondary',
                        click: function () {
                            finish({ status: 'cancelled' });
                        }
                    }
                ],
                closed: function () {
                    finish({ status: 'closed' });
                }
            });

            $modal.modal('openModal');
            $form.submit();

            // Background polling resolves the order as soon as Tuna confirms capture,
            // regardless of whether the challenge iframe loaded visibly.
            pollOrderStatusWhileOpen(orderId, function (statusResult) {
                finish({ status: statusResult });
            }, function () {
                return completed;
            });

            maxTimeoutTimer = setTimeout(function () {
                finish({ status: 'timeout' });
            }, maxChallengeMs);
        }

        /**
         * Open the Tuna 3DS modal on the checkout page.
         * Supports both V1 (threeDSInfo.paRequest) and V2 (setupPayerInfo) formats.
         */
        function openCheckout3DSModal(data, onComplete) {
            const info = data.threeDSInfo || {};

            if (is3DSV1Info(info)) {
                try {
                    const tuna = Tuna(data.sessionId, data.env);
                    const modalObserver = prepareTunaV2ThreeDSModal();
                    tuna.open3dsModal(data.threeDSInfo, data.methodID, data.paymentKey, function (result) {
                        if (modalObserver) {
                            modalObserver.disconnect();
                        }
                        console.log('[Tuna 3DS Checkout] modal callback:', result);
                        if (typeof onComplete === 'function') {
                            onComplete(result);
                        }
                    });
                } catch (e) {
                    console.error('[Tuna 3DS Checkout] Erro ao abrir modal:', e);
                    if (typeof onComplete === 'function') {
                        onComplete(null);
                    }
                }
                return;
            }

            if (is3DSV2Info(info)) {
                openCheckout3DSV2Modal(info, data.orderId, onComplete);
                return;
            }

            console.error('[Tuna 3DS Checkout] Formato de dados 3DS não reconhecido:', info);
            if (typeof onComplete === 'function') {
                onComplete(null);
            }
        }

        function fillInstallmentsSelector() {
            const firstCreditCardValue = parseFloat($(" #tuna_first_credit_card_value").val().replace(',', '.')).toFixed(2);
            const secondCreditCardValue = parseFloat($(" #tuna_second_credit_card_value").val().replace(',', '.')).toFixed(2);

            $(' #tuna_first_credit_card_installments').empty();
            $.each(getInstallments(firstCreditCardValue), function (i, item) {
                $(' #tuna_first_credit_card_installments').append($('<option>', {
                    value: item.value,
                    text: item.text
                }));
            });
            $(' #tuna_second_credit_card_installments').empty();
            $.each(getInstallments(secondCreditCardValue), function (i, item) {
                $(' #tuna_second_credit_card_installments').append($('<option>', {
                    value: item.value,
                    text: item.text
                }));
            });
            refreshOrderInfo();
        }

        function onPayWithTwoCardsValuesChanges(cardValueIndex) {
            resetOrderInfo();
            const cartTotal = getOrderTotal();
            let changedFieldID, otherFieldID;

            if (cardValueIndex == 1) {
                changedFieldID = " #tuna_first_credit_card_value";
                otherFieldID = " #tuna_second_credit_card_value";
            } else {
                changedFieldID = " #tuna_second_credit_card_value";
                otherFieldID = " #tuna_first_credit_card_value";
            }

            if (parseFloat($(changedFieldID).val()) >= cartTotal) {
                const valuePerCard = (cartTotal / 2).toFixed(2);
                $(otherFieldID).val(valuePerCard.toString().replace('.', ','));
                $(changedFieldID).val((valuePerCard * 2 == cartTotal ? valuePerCard : valuePerCard + 0.01).toString().replace('.', ','));
            } else {
                const valueDiff = parseFloat($(changedFieldID).val().replace(',', '.'));
                $(otherFieldID).val((cartTotal - valueDiff).toFixed(2).toString().replace('.', ','));
                $(changedFieldID).val(parseFloat($(changedFieldID).val().replace(',', '.')).toFixed(2).toString().replace('.', ','));
            }
            fillInstallmentsSelector();
        }

        function getInstallments(value) {
            let feeList = window.checkoutConfig.payment.tunagateway.feeList;
            const referenceValue = value || getOrderTotal();

            const getValorTotal = (valorTotal, juros) => {
                return (valorTotal * (1 + juros));
            };

            const getValorParcela = (valorTotal, parcela, juros) => {
                return (valorTotal * (1 + juros)) / parcela;
            };

            let installmentIndex = 0;
            let result = [];
            feeList.forEach(value => {
                installmentIndex++;
                let finalText = '';
                let installmentValue, totalValue;
                if (value * 1 === 0) {
                    installmentValue = referenceValue / installmentIndex;
                    totalValue = referenceValue;
                } else {
                    let fee = (value * 1) / 100.00;
                    installmentValue = getValorParcela(referenceValue, installmentIndex, fee);
                    totalValue = getValorTotal(referenceValue, fee);
                }

                const minimumInstallmentValue = parseFloat(window.checkoutConfig.payment.tunagateway.minimum_installment_value ?? -1);

                if (minimumInstallmentValue > 0 && installmentIndex !== 1 && installmentValue < minimumInstallmentValue)
                    return;

                finalText = installmentIndex + 'x ' + priceUtils.formatPrice(installmentValue) + ' (' + priceUtils.formatPrice(totalValue) + ')';
                result.push({
                    'value': installmentIndex,
                    'text': finalText
                });
            });

            return result;
        }

        function getFallbackCardImageMap() {
            const baseUrl = require.toUrl('Tuna_TunaGateway/images/');

            return {
                AMAZON: baseUrl + 'AMAZON.png',
                AMEX: baseUrl + 'AMEX.png',
                CIRRUS: baseUrl + 'CIRRUS.png',
                DINNERS: baseUrl + 'DINNERS.png',
                DIRECTDEBIT: baseUrl + 'DIRECT_DEBIT.png',
                DISCOVER: baseUrl + 'DISCOVER.png',
                EBAY: baseUrl + 'EBAY.png',
                EWAY: baseUrl + 'EWAY.png',
                JCB: baseUrl + 'JCB.png',
                MAESTRO: baseUrl + 'MAESTRO.png',
                MASTERCARD: baseUrl + 'MASTERCARD.png',
                MASTER: baseUrl + 'MASTERCARD.png',
                PAYPAL: baseUrl + 'PAYPAL.png',
                SAGE: baseUrl + 'SAGE.png',
                SHOPIFY: baseUrl + 'SHOPIFY.png',
                SKRILLMONEYBOOKERS: baseUrl + 'SKRILL_MONEYBOOKERS.png',
                SKRILL: baseUrl + 'SKRILL.png',
                SOLO2: baseUrl + 'SOLO_2.png',
                SOLO: baseUrl + 'SOLO.png',
                VISAELECTRON: baseUrl + 'VISA_ELECTRON.png',
                VISA: baseUrl + 'VISA.png',
                WESTERNUNION: baseUrl + 'WESTERN_UNION.png',
                WORLDPAY: baseUrl + 'WORLDPAY.png',
                W: baseUrl + 'W.png',
                UNKNOWN: baseUrl + 'UNKNOWN.svg'
            };
        }

        function secondCardRadioChanged() {
            if ($("#tuna_second_card_radio_saved").prop("checked")) {
                $("#secondNewCardDiv").hide();
                $("#secondSavedCardDiv").show();
            } else {
                $("#secondSavedCardDiv").hide();
                $("#secondNewCardDiv").show();
            }
        };

        function firstCardRadioChanged() {
            if ($("#tuna_first_card_radio_saved").prop("checked")) {
                $("#newCardDiv").hide();
                $("#savedCardDiv").show();
            } else {
                $("#savedCardDiv").hide();
                $("#newCardDiv").show();
            }
        };

        const payUsingTwoCardsClicked = function (isUsingTwoCards) {
            if (isUsingTwoCards === undefined) {
                isUsingTwoCards = $(" #payingWithTwoCards").is(":checked");
            }

            if (isUsingTwoCards) {
                // Pay with two cards
                const savedCards = window.checkoutConfig.payment.tunagateway.savedCreditCards;
                $(" #secondCardSelectorDiv").show();
                if (!savedCards || savedCards.length == 0) {
                    $(" #tuna_second_savedCard_label").remove();
                    $(" #tuna_second_new_card_radio").prop("checked", true);
                    $(" #secondNewCardDiv").show();
                } else {
                    $(" #tuna_second_card_radio_saved").prop("checked", true);
                    $(" #secondSavedCardDiv").show();
                }
                $(" #payingWithTwoCards").prop("checked", true).val("1");
                $(" #payUsingTwoCardsLink").text("Pagar usando um cartão");
                $(" #installmentsDiv").hide();

                const valuePerCard = (getOrderTotal() / 2).toFixed(2);
                $(" #tuna_second_credit_card_value").val(valuePerCard.toString().replace('.', ','));
                $(" #firstCardValueDiv").show();
                $(" #first_card_installments_div").show();
                $(" #tuna_first_credit_card_value").val((valuePerCard * 2 == getOrderTotal() ? valuePerCard : valuePerCard + 0.01).toString().replace('.', ','));

                fillInstallmentsSelector();
            } else {
                // Pay with one card
                $(" #payingWithTwoCards").prop("checked", false).val("0");
                $(" #installmentsDiv").show();
                $(" #first_card_installments_div").hide();
                $(" #secondCardSelectorDiv").hide();
                $(" #firstCardValueDiv").hide();
                $(" #payUsingTwoCardsLink").text("Pagar usando dois cartões");
                resetOrderInfo();
            }
        };

        function getOrderTotal() {
            return parseFloat(quote.getTotals()()['total_segments'][quote.getTotals()()['total_segments'].length - 1].value, 10);
        }

        function addMasks() {
            const cpfMask = '000.000.000-009';
            const cnpjMask = 'AA.AAA.AAA/AAAA-00';
            const resolveMask = function (val) {
                const clean = (val || '').replace(/[^0-9a-zA-Z]/g, '');
                return (!/[a-zA-Z]/.test(clean) && clean.length <= 11) ? cpfMask : cnpjMask;
            };
            const cpfCnpjpOptions = {
                onKeyPress: function (val, e, field, options) {
                    field.mask(resolveMask(val), options);
                }
            };
            try {
                const $document = $(' #tuna_credit_card_document');
                // intercepta a letra no input bruto, antes que a máscara numérica de CPF a descarte
                $document.off('input.cpfCnpjLetter').on('input.cpfCnpjLetter', function () {
                    const instance = $(this).data('mask');
                    if (/[a-zA-Z]/.test($(this).val()) && (!instance || instance.mask !== cnpjMask)) {
                        $(this).mask(cnpjMask, cpfCnpjpOptions);
                    }
                });
                $document.mask(resolveMask($document.val()), cpfCnpjpOptions);
                $(" #tuna_first_credit_card_value").mask("9999999999,99");
                $(" #tuna_second_credit_card_value").mask("999999999,99");
                $(" #tuna_credit_card_code").mask("999");
                $(" #tuna_second_credit_card_code").mask("999");
                $(" CcCvv").mask("999");
                $(" #tuna_credit_card_number").mask("9999 9999 9999 9999");
                $(" #tuna_second_credit_card_number").mask("9999 9999 9999 9999");
                $(" #tuna_billing_address_zip").mask("99.999-999");

                $(' #tuna_billing_address_phone').mask('(00) 0000-00009');

                $(document).on("blur", " #tuna_billing_address_phone", function (event) {
                    if ($(this).val().length == 15) {
                        $(' #tuna_billing_address_phone').mask('(00) 00000-0009');
                    } else {
                        $(' #tuna_billing_address_phone').mask('(00) 0000-00009');
                    }
                });
            } catch (e) {}
        }

        function valid_credit_card(value) {
            // Accept only digits, dashes or spaces
            if (/[^0-9-\s]+/.test(value)) return false;

            // The Luhn Algorithm. It's so pretty.
            let nCheck = 0, bEven = false;
            value = value.replace(/\D/g, "");

            for (var n = value.length - 1; n >= 0; n--) {
                var cDigit = value.charAt(n),
                    nDigit = parseInt(cDigit, 10);

                if (bEven && (nDigit *= 2) > 9) nDigit -= 9;

                nCheck += nDigit;
                bEven = !bEven;
            }

            return (nCheck % 10) == 0;
        }

        function addEvents() {
            try {
                $("#tuna_first_credit_card_value").on("blur", function () {
                    onPayWithTwoCardsValuesChanges(1);
                });
                $("#tuna_second_credit_card_value").on("blur", function () {
                    onPayWithTwoCardsValuesChanges(2);
                });
                $('#tuna_first_credit_card_installments').on("change", function () {
                    refreshOrderInfo();
                });
                $(' #tuna_second_credit_card_installments').on("change", _ => refreshOrderInfo());
                $(document)
                    .off("change.tunaTwoCards", "#payingWithTwoCards")
                    .on("change.tunaTwoCards", "#payingWithTwoCards", function () {
                        payUsingTwoCardsClicked($(this).is(":checked"));
                    });

                $(document)
                    .off("click.tunaTwoCards", "#payUsingTwoCardsLink")
                    .on("click.tunaTwoCards", "#payUsingTwoCardsLink", function (event) {
                        event.preventDefault();
                        const nextState = !$(" #payingWithTwoCards").is(":checked");
                        $(" #payingWithTwoCards").prop("checked", nextState).trigger("change");
                    });
                $(" #checkmo").on("click", resetOrderInfo);

                $(" #tuna_billing_address_country").on("change", _ => {
                    // Fix unknown info
                    if ($(" #control").length == 1) {
                        $(" #control").remove();
                        $(" #tuna_billing_address_country").val("BR");
                    }

                    let selectCountryID = $(" #tuna_billing_address_country option:selected").val();
                    let countryRegions = window.checkoutConfig.countries.find(c => c.id == selectCountryID).regions;
                    $(' #tuna_billing_address_state').find('option').remove();
                    countryRegions.forEach(region => {
                        let option = new Option(region.name, region.id);
                        $(' #tuna_billing_address_state').append(option);
                    });
                });

                $(document).on('change', 'input[name$="[qty]"]', function () {
                    var deferred = $.Deferred();
                    getTotalsAction([], deferred);
                });

                $(" #tuna_credit_card_installments").on("change", () => {
                    if ($(" #tuna").prop("checked")) {
                        refreshOrderInfo();
                    } else {
                        resetOrderInfo();
                    }
                });

                $('input[type=radio][name=billingAddress]').on("change", function () {
                    $(" #billingAddressFields").hide();
                });

                $(document).on("change", "input[name=secondCardRadio]", function () {
                    secondCardRadioChanged();
                });
                $(document).on("change", "input[name=firstCardRadio]", function () {
                    firstCardRadioChanged();
                });
            } catch (e) {}
        }

        function getOrderTotal() {
            return parseFloat(quote.getTotals()()['total_segments'][quote.getTotals()()['total_segments'].length - 1].value, 10);
        }

        function getInstallments(value) {
            let feeList = window.checkoutConfig.payment.tunagateway.feeList;
            const referenceValue = value || getOrderTotal();

            let installmentIndex = 0;
            let result = [];
            feeList.forEach(value => {
                installmentIndex++;
                let finalText = '';
                let installmentValue, totalValue;
                if (value * 1 === 0) {
                    installmentValue = referenceValue / installmentIndex;
                    totalValue = referenceValue;
                } else {
                    let fee = (value * 1) / 100.00;
                    installmentValue = (referenceValue * (1 + fee)) / installmentIndex;
                    totalValue = (referenceValue * (1 + fee));
                }

                const minimumInstallmentValue = parseFloat(window.checkoutConfig.payment.tunagateway.minimum_installment_value ?? -1);

                if (minimumInstallmentValue > 0 && installmentIndex !== 1 && installmentValue < minimumInstallmentValue)
                    return;

                finalText = installmentIndex + 'x ' + priceUtils.formatPrice(installmentValue) + ' (' + priceUtils.formatPrice(totalValue) + ')';
                result.push({
                    'value': installmentIndex,
                    'text': finalText
                });
            });

            return result;
        }

        return Component.extend({
            defaults: {
                template: 'Tuna_TunaGateway/payment/credit',
            },

            tuna: null,

            initialize: function () {
                this._super();

                if (!window.tunaImages || typeof window.tunaImages !== 'object') {
                    window.tunaImages = {};
                }

                var sessionID = window.checkoutConfig.payment.tunagateway.sessionid;
                var env = window.checkoutConfig.payment.tunagateway.useSandboxBundle ? 'sandbox' : 'production';

                if (sessionID)
                    this.tuna = Tuna(sessionID, env);
            },

            afterRender: function () {
                $("#creditTitle").html(window.checkoutConfig.payment.tunagateway.title_credit);
                if (!this.tuna) {
                    $("#badNewsDiv").show();
                } else {
                    // Hide the saved card radio form if there are no saved cards for first card
                    if (!this.getStoredCreditCards() || this.getStoredCreditCards().length <= 0) {
                        $('#tuna_first_savedCard_label').hide();
                        $('#tuna_first_card_radio_saved').prop('checked', false);
                        $('#tuna_first_new_card_radio').prop('checked', true);
                        $('#newCardDiv').show();
                    }

                    $("#divCreditOnly").one('click', function () {
                        $("button.defaultTunaButton").addClass("action primary checkout");
                    });
                    setTimeout(function () {
                        addEvents();
                        addMasks();
                    }, 500);
                }
            },

            enableBillingAddressFields: function () {
                $(" #billingAddressFields").show();
                $("input[name='billingAddress']").prop("checked", false);
            },
            hideBillingAddressFields: function () {
                $(' #billingAddressFields').hide();
            },
            allowCard: function () {
                return window.checkoutConfig.payment.tunagateway.allow_card &&
                    window.checkoutConfig.payment.tunagateway.allow_card === "1";
            },
            allowPaymentWithTwoCards: function () {
                return window.checkoutConfig.payment.tunagateway.allow_pay_with_two_cards &&
                    window.checkoutConfig.payment.tunagateway.allow_pay_with_two_cards === "1";
            },
            isTunaActive: function () {
                return window.checkoutConfig.payment.tunagateway.tuna_active &&
                    window.checkoutConfig.payment.tunagateway.tuna_active === "1";
            },
            getStoredCreditCards: function () {
                return window.checkoutConfig.payment.tunagateway.savedCreditCards;
            },
            getBillingAddresses: function () {
                return window.checkoutConfig.payment.tunagateway.billingAddresses;
            },
            getCountries: function () {
                return window.checkoutConfig.countries;
            },
            getCreditCardFlag: function (brand) {
                const fallbackImages = getFallbackCardImageMap();
                const images = (window.tunaImages && typeof window.tunaImages === 'object')
                    ? Object.assign({}, fallbackImages, window.tunaImages)
                    : fallbackImages;
                const normalizedBrand = ((brand || 'UNKNOWN') + '').toUpperCase();

                return images[normalizedBrand] || images.UNKNOWN || '';
            },
            getMailingAddress: function () {
                return window.checkoutConfig.payment.checkmo.mailingAddress;
            },
            getInstructions: function () {
                return window.checkoutConfig.payment.instructions[this.item.method];
            },
            selectStoredCard: function (paymentCardIndex, cc) {
                if (paymentCardIndex === 1) {
                    $("input[id^='tuna_card_cvv_']").hide();
                    $(" #tuna_card_cvv_" + cc.token).show();
                } else {
                    $("input[id^='tuna_second_card_cvv_']").hide();
                    $(" #tuna_second_card_cvv_" + cc.token).show();
                }
            },
            getMonthsValues: function () {
                return _.map(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'], function (value, key) {
                    return {
                        'value': key + 1,
                        'month': value
                    };
                });
            },
            getYearsValues: function () {
                let thisYear = (new Date()).getFullYear();
                let maxYear = thisYear + 20;
                let years = [];
                for (let i = thisYear; i < maxYear; i++) {
                    years.push(i);
                }

                return _.map(years, function (value, key) {
                    return {
                        'value': value,
                        'year': value
                    };
                });
            },
            getInstallments: function (value) {
                return getInstallments(value);
            },
            onlyNumbers: function (value) {
                return value.replace(/\D/g, '');
            },
            isCPFValid: function (cpf) {
                cpf = cpf.replace(/[^\d]+/g, '');
                if (cpf == '') return false;
                if (cpf.length != 11 ||
                    cpf == "00000000000" ||
                    cpf == "11111111111" ||
                    cpf == "22222222222" ||
                    cpf == "33333333333" ||
                    cpf == "44444444444" ||
                    cpf == "55555555555" ||
                    cpf == "66666666666" ||
                    cpf == "77777777777" ||
                    cpf == "88888888888" ||
                    cpf == "99999999999")
                    return false;
                let add = 0;
                for (let i = 0; i < 9; i++)
                    add += parseInt(cpf.charAt(i)) * (10 - i);
                let rev = 11 - (add % 11);
                if (rev == 10 || rev == 11)
                    rev = 0;
                if (rev != parseInt(cpf.charAt(9)))
                    return false;
                add = 0;
                for (let i = 0; i < 10; i++)
                    add += parseInt(cpf.charAt(i)) * (11 - i);
                rev = 11 - (add % 11);
                if (rev == 10 || rev == 11)
                    rev = 0;
                if (rev != parseInt(cpf.charAt(10)))
                    return false;
                return true;
            },
            isCNPJValid: function (cnpj) {

                cnpj = (cnpj || '').toUpperCase().replace(/[^0-9A-Z]/g, '');

                if (cnpj == '') return false;

                if (cnpj.length != 14)
                    return false;

                if (/^(.)\1{13}$/.test(cnpj))
                    return false;

                const charValue = (c) => c.charCodeAt(0) - 48;

                let tamanho = cnpj.length - 2
                let numeros = cnpj.substring(0, tamanho);
                let digitos = cnpj.substring(tamanho);
                let soma = 0;
                let pos = tamanho - 7;
                for (let i = tamanho; i >= 1; i--) {
                    soma += charValue(numeros.charAt(tamanho - i)) * pos--;
                    if (pos < 2)
                        pos = 9;
                }
                let resultado = soma % 11 < 2 ? 0 : 11 - soma % 11;
                if (resultado != digitos.charAt(0))
                    return false;

                tamanho = tamanho + 1;
                numeros = cnpj.substring(0, tamanho);
                soma = 0;
                pos = tamanho - 7;
                for (let i = tamanho; i >= 1; i--) {
                    soma += charValue(numeros.charAt(tamanho - i)) * pos--;
                    if (pos < 2)
                        pos = 9;
                }
                resultado = soma % 11 < 2 ? 0 : 11 - soma % 11;
                if (resultado != digitos.charAt(1))
                    return false;

                return true;

            },

            isActive: function () {
                let tunaGateway = window?.checkoutConfig?.payment?.tunagateway;

                return tunaGateway?.allow_card === "1";
            },
            endOrder: function (self, creditCardData, secondCreditCardData, paymentData, messageContainer, isBoleto = false, isPix = false, isCrypto = false, isLink = false, handle3dsOnCheckout = false) {

                const pushCreditCard = (array, creditCardData) => {
                    const card = {
                        'card_holder_name': creditCardData.cardHolderName,
                        'credit_card_token': creditCardData.token,
                        'credit_card_brand': creditCardData.brand,
                        'credit_card_expiration_month': creditCardData.expirationMonth,
                        'credit_card_expiration_year': creditCardData.expirationYear,
                        'credit_card_installments': creditCardData.installments,
                        'credit_card_amount': creditCardData.amount
                    };
                    if (creditCardData.authenticationInformation) {
                        card['three_ds_auth_reference_id'] = creditCardData.authenticationInformation.referenceId;
                        card['three_ds_auth_transaction_id'] = creditCardData.authenticationInformation.transactionId;
                    }
                    array.push(card);
                }
                let creditCards = [];
                if (creditCardData)
                    pushCreditCard(creditCards, creditCardData);
                if (secondCreditCardData)
                    pushCreditCard(creditCards, secondCreditCardData);

                const additionalData = {
                    'buyer_document': $(' #tuna_credit_card_document').val(),
                    'session_id': window.checkoutConfig.payment.tunagateway.sessionid,
                    'credit_card_data': JSON.stringify(creditCards),
                    'buyer_name': isBoleto ? $(' #tuna_boleto_holder').val() : "",
                    'is_boleto_payment': isBoleto ? "true" : "false",
                    'is_crypto_payment': isCrypto ? "true" : "false",
                    'is_pix_payment': isPix ? "true" : "false",
                    'is_link_payment': isLink ? "true" : "false",
                    'is_googlepay_payment': 'false',
                    'is_applepay_payment': 'false',
                    'wallet_token_provider': '',
                    'wallet_token': '',
                    'payment_type': isBoleto ? "TUNA_EBOL" : isPix ? "TUNA_EPIX" : isCrypto ? "TUNA_ECRYPTO" : isLink ? "TUNA_ELINK" : "TUNA_ECAC",
                };

                if (Object.prototype.hasOwnProperty.call(paymentData, '__disableTmpl')) {
                    delete paymentData.__disableTmpl;
                }
                if (Object.prototype.hasOwnProperty.call(paymentData, 'disableTmpl')) {
                    delete paymentData.disableTmpl;
                }
                if (Object.prototype.hasOwnProperty.call(paymentData, 'title')) {
                    delete paymentData.title;
                }

                const placeOrderPaymentData = Object.assign({}, paymentData, {
                    method: this.getCode(),
                    additional_data: additionalData
                });

                $.when(setPaymentInformationAction(messageContainer, {
                    'method': this.getCode(),
                    'additional_data': additionalData
                })).done(function () {
                    delete paymentData['title'];
                    $.when(
                        placeOrder(placeOrderPaymentData, messageContainer)).done(function () {
                        if (handle3dsOnCheckout) {
                            self.handle3dsAfterPlaceOrder(messageContainer);
                            return;
                        }
                        $.mage.redirect(window.checkoutConfig.tuna_payment);
                    }).fail(function (result) {
                        alert({
                            title: $.mage.__('Ocorreu um erro no processamento'),
                            content: $.mage.__(result.responseJSON ? result.responseJSON.message : 'Erro inesperado')
                        });
                    });
                }).fail(function () {
                    alert({
                        title: $.mage.__('Algo deu errado'),
                        content: $.mage.__('Ocorreu um erro no processamento. Por favor, tente novamente')
                    });
                }).always(function () {

                    // fullScreenLoader.stopLoader();
                });
            },

            /**
             * After a credit-card place order, check whether the backend returned a 3DS challenge.
             * If so, open the Tuna 3DS modal (V1 via SDK or V2 manual iframe) on the checkout page.
             */
            handle3dsAfterPlaceOrder: function (messageContainer) {
                const self = this;

                jQuery.ajax({
                    type: 'POST',
                    cache: false,
                    url: '/tunagateway/checkout/get3dsstatus',
                    success: function (response) {
                        if (response.error) {
                            alert({
                                title: $.mage.__('Algo deu errado'),
                                content: $.mage.__(response.message)
                            });
                            return;
                        }

                        if (!response.needs3ds) {
                            $.mage.redirect(window.checkoutConfig.tuna_payment);
                            return;
                        }

                        // Backend may have regenerated the Tuna session for 3DS.
                        // Update the TunaJS V2 instance and checkout config before opening the modal.
                        if (response.sessionId) {
                            window.checkoutConfig.payment.tunagateway.sessionid = response.sessionId;
                            self.tuna = Tuna(response.sessionId, response.env);
                        }

                        function openModalAndHandleResult(modalData) {
                            openCheckout3DSModal(modalData, function (result) {
                            const status = result && (result.status !== undefined ? result.status : result);
                            if (status === 'cancelled' || status === 'closed') {
                                self.cancelPending3dsOrder(response.orderId, messageContainer);
                                return;
                            }
                            if (status === 'error') {
                                alert({
                                    title: $.mage.__('Falha na autenticação'),
                                    content: $.mage.__(result.message || 'Não foi possível iniciar o desafio 3DS.')
                                });
                                self.cancelPending3dsOrder(response.orderId, messageContainer);
                                return;
                            }
                            if (status === 'completed' || status === 'noChallenge' || status === 'timeout') {
                                // The V2 modal already polls Tuna status in the background;
                                // reaching here means the payment was approved or the modal timed out.
                                $.mage.redirect(window.checkoutConfig.tuna_payment);
                                return;
                            }
                            // Fallback for unexpected V1/SDK results: redirect to success page.
                            $.mage.redirect(window.checkoutConfig.tuna_payment);
                            });
                        }

                        const setupPayerInfo = response.threeDSInfo || {};
                        if (is3DSV2Info(setupPayerInfo) && getPaymentMethodIdentifier(setupPayerInfo)) {
                            // The Init response creates the V2 transaction. DDC must
                            // finish its SaveBrowserData/CollectRedirect callbacks
                            // before Continue can return the actual challenge info.
                            collect3DSDeviceDataV2(setupPayerInfo, function (ddcResult) {
                                console.log('[Tuna 3DS Checkout] DDC V2 pós-Init concluído:', ddcResult);
                                continuePayment3DS(setupPayerInfo, function (continueResponse, continueError) {
                                    const continueThreeDSInfo = getContinueThreeDSInfo(continueResponse);
                                    const continueMethod = continueResponse
                                        && continueResponse.methods
                                        && continueResponse.methods[0];
                                    const continueStatus = String(
                                        (continueResponse && continueResponse.status)
                                        || (continueMethod && continueMethod.status)
                                        || ''
                                    );
                                    if (continueThreeDSInfo) {
                                        const continueData = Object.assign({}, response, {
                                            threeDSInfo: continueThreeDSInfo,
                                            methodID: continueResponse.methods
                                                && continueResponse.methods[0]
                                                && (continueResponse.methods[0].methodId
                                                    || continueResponse.methods[0].methodID
                                                    || continueResponse.methods[0].methodid
                                                    || 0),
                                            paymentKey: continueResponse.paymentKey
                                                || continueResponse.paymentkey
                                                || response.paymentKey
                                                || response.paymentkey
                                        });
                                        console.log('[Tuna 3DS Continue] threeDSInfo retornado; abrindo modal.');
                                        openModalAndHandleResult(continueData);
                                        return;
                                    }

                                    if (!continueError && ['2', '8', '9'].indexOf(continueStatus) !== -1) {
                                        console.log('[Tuna 3DS Continue] pagamento já concluído:', continueStatus);
                                        $.mage.redirect(window.checkoutConfig.tuna_payment);
                                        return;
                                    }

                                    if (!continueError && ['4', '-1', '6', 'N', 'A', 'B', 'E'].indexOf(continueStatus) !== -1) {
                                        alert({
                                            title: $.mage.__('Falha na autenticação'),
                                            content: $.mage.__('Payment/Continue retornou status ' + continueStatus + '.')
                                        });
                                        self.cancelPending3dsOrder(response.orderId, messageContainer);
                                        return;
                                    }

                                    if (continueError) {
                                        console.warn('[Tuna 3DS Continue] fallback para setupPayerInfo:', continueError);
                                    } else {
                                        console.warn('[Tuna 3DS Continue] resposta sem threeDSInfo; fallback para setupPayerInfo.');
                                    }
                                    openModalAndHandleResult(response);
                                });
                            });
                            return;
                        }

                        openModalAndHandleResult(response);
                    },
                    error: function (xhr) {
                        let message = 'Erro ao verificar status do 3DS.';
                        if (xhr.responseJSON && xhr.responseJSON.message) {
                            message = xhr.responseJSON.message;
                        }
                        alert({
                            title: $.mage.__('Algo deu errado'),
                            content: $.mage.__(message)
                        });
                    }
                });
            },

            /**
             * Allow the shopper to cancel a pending 3DS order and return to the checkout.
             */
            cancelPending3dsOrder: function (orderId, messageContainer) {
                jQuery.ajax({
                    type: 'POST',
                    data: { order_id: orderId },
                    cache: false,
                    url: '/tunagateway/checkout/restorequote',
                    success: function (response) {
                        if (response.success) {
                            window.location.href = response.redirectUrl;
                        } else {
                            alert({
                                title: $.mage.__('Algo deu errado'),
                                content: $.mage.__(response.message)
                            });
                        }
                    },
                    error: function () {
                        alert({
                            title: $.mage.__('Algo deu errado'),
                            content: $.mage.__('Não foi possível restaurar o carrinho.')
                        });
                    }
                });
            },
            isUsingFirstSavedCard: function () {
                return $("#tuna_first_card_radio_saved").prop("checked");
            },
            isUsingSecondSavedCard: function () {
                return $("#tuna_second_card_radio_saved").prop("checked");
            },
            isUsingNewFirstCard: function () {
                return $("#tuna_first_new_card_radio").prop("checked");
            },
            isUsingNewSecondCard: function () {
                return $("#tuna_second_new_card_radio").prop("checked");
            },
            isUsingTwoCards: function () {
                return $("#payingWithTwoCards").val() === "1";
            },
            isBoletoPayment: function () {
                return false;
            },
            isCryptoPayment: function () {
                return false;
            },
            isPixPayment: function () {
                return false;
            },
            isLinkPayment: function () {
                return false;
            },
            getSelectedCardToken: function (cardIndex) {
                const fieldname = cardIndex === 1 ? "firstStoredCard" : "secondStoredCard";
                return $(`input[name='${fieldname}']:checked`).attr("id").substring(cardIndex === 1 ? 16 : 17, $(`input[name='${fieldname}']:checked`).attr("id").length);
            },
            validateFirstNewCardData: function () {
                if (!$(' #tuna_credit_card_holder')[0].value)
                    return "holderInvalidInfo";

                let cardNumber = this.onlyNumbers($(' #tuna_credit_card_number')[0].value);
                if (!cardNumber || !valid_credit_card(cardNumber))
                    return "creditCardInvalidInfo";

                let expirationYear = $(' #tuna_credit_card_expiration_year')[0].value;
                let expirationMonth = $(' #tuna_credit_card_expiration_month')[0].value;

                if (!expirationMonth || !expirationYear)
                    return "validityDateInvalidInfo";

                let expireDate = new Date(expirationYear, parseInt(expirationMonth) - 1);
                if (expireDate < new Date(Date.year, Date.month))
                    return "validityDateInvalidInfo";

                if (!$(" #tuna_credit_card_code")[0].value || $(" #tuna_credit_card_code")[0].value < 3)
                    return "cvvInvalidInfo";
            },
            validateSecondNewCardData: function () {
                if (!$(' #tuna_second_credit_card_holder')[0].value)
                    return "secondHolderInvalidInfo";

                let cardNumber = this.onlyNumbers($(' #tuna_second_credit_card_number')[0].value);
                if (!cardNumber || !valid_credit_card(cardNumber))
                    return "secondCreditCardInvalidInfo";

                let expirationYear = $(' #tuna_second_credit_card_expiration_year')[0].value;
                let expirationMonth = $(' #tuna_second_credit_card_expiration_month')[0].value;

                if (!expirationMonth || !expirationYear)
                    return "secondValidityDateInvalidInfo";

                let expireDate = new Date(expirationYear, parseInt(expirationMonth) - 1);
                if (expireDate < new Date(Date.year, Date.month))
                    return "secondValidityDateInvalidInfo";

                if (!$(" #tuna_second_credit_card_code")[0].value || $(" #tuna_second_credit_card_code")[0].value < 3)
                    return "secondCvvInvalidInfo";
            },
            validateFirstSavedCardData: function () {
                if ($("input[name='firstStoredCard']:checked").length > 0) {
                    if (!$("#tuna_card_cvv_" + this.getSelectedCardToken(1)).val())
                        return "cvvSavedInvalidInfo";
                } else
                    return "noCreditCardSelected";
            },
            validateSecondSavedCardData: function () {
                if ($("input[name='secondStoredCard']:checked").length > 0) {
                    if (!$(`#tuna_second_card_cvv_${this.getSelectedCardToken(2)}`).val())
                        return "secondCvvSavedInvalidInfo";
                } else
                    return "secondNoCreditCardSelected";
            },
            isFieldsValid: function () {
                if (this.isUsingTwoCards()) {
                    if (this.isUsingNewFirstCard()) {
                        const response = this.validateFirstNewCardData();
                        if (response)
                            return response;
                    } else if (this.isUsingFirstSavedCard()) {
                        const response = this.validateFirstSavedCardData();
                        if (response)
                            return response;
                    }
                    if (this.isUsingNewSecondCard()) {
                        const response = this.validateSecondNewCardData();
                        if (response)
                            return response;
                    } else if (this.isUsingSecondSavedCard()) {
                        const response = this.validateSecondSavedCardData();
                        if (response)
                            return response;
                    }
                } else if (this.isUsingNewFirstCard()) {
                    const response = this.validateFirstNewCardData();
                    if (response)
                        return response;
                } else if (this.isUsingFirstSavedCard()) {
                    const response = this.validateFirstSavedCardData();
                    if (response)
                        return response;
                } else {
                    return "error";
                }

                let documentValue = $(' #tuna_credit_card_document').val();
                const hasDocument = !!documentValue;
                const isValidDocument = this.isCNPJValid(documentValue) || this.isCPFValid(documentValue);
                if (!(hasDocument && isValidDocument)) {
                    return "cpfInvalidInfo";
                }

                return null;
            },
            getSavedCardDataByIndex: async function (cardIndex) {
                const tokenizator = Tuna(window.checkoutConfig.payment.tunagateway.sessionid).tokenizator();
                const creditCardData = this.getStoredCreditCards().find(cc => cc.token === this.getSelectedCardToken(cardIndex));
                const cvvFieldId = cardIndex == 1
                    ? `tuna_card_cvv_${creditCardData.token}`
                    : `tuna_second_card_cvv_${creditCardData.token}`;
                const creditCardCvv = $(`#${cvvFieldId}:visible`).val();
                const bindResponse = await tokenizator.bind(creditCardData.token, creditCardCvv);

                if (bindResponse && bindResponse.code == 1)
                    return {
                        cardData: creditCardData,
                        authenticationInformation: bindResponse.authenticationInformation || null
                    };
                return null;
            },
            tokenizeCardData: async function (cardData) {
                const tokenizator = Tuna(window.checkoutConfig.payment.tunagateway.sessionid).tokenizator();
                let generateResponse = await tokenizator.generate(cardData);

                if (generateResponse.code == 1)
                    return {
                        token: generateResponse.token,
                        brand: generateResponse.brand,
                        expirationMonth: cardData.expirationMonth,
                        expirationYear: cardData.expirationYear,
                        cardHolderName: cardData.cardHolderName,
                        authenticationInformation: generateResponse.authenticationInformation || null
                    };
                return null;
            },
            is3DSEnabled: function () {
                return window.checkoutConfig.payment.tunagateway.enable_3ds === "1";
            },

            placeOrder: async function () {
                if ($(" #customer-email").val() == "" && $(" authentication-wrapper").css("display") == "block") {
                    alert({
                        title: $.mage.__('Algo deu errado'),
                        content: $.mage.__('Operação só pode ser realizada após o preenchimento do campo e-mail.')
                    });
                    return false;
                }
                let self = this;
                let paymentData = quote.paymentMethod();
                let messageContainer = this.messageContainer;
                let fieldCheckResponse = this.isFieldsValid();
                if (!fieldCheckResponse) {
                    const is3dsEnabled = this.is3DSEnabled();

                    if (this.isUsingTwoCards()) {

                        let firstCreditCardData, secondCreditCarData;

                        let firstAuthInfo = null;
                        let secondAuthInfo = null;

                        if (this.isUsingFirstSavedCard()) {
                            const savedResult = await this.getSavedCardDataByIndex(1);
                            firstCreditCardData = savedResult ? savedResult.cardData : null;
                            firstAuthInfo = savedResult ? savedResult.authenticationInformation : null;
                            if (firstCreditCardData && firstAuthInfo) {
                                firstCreditCardData.authenticationInformation = firstAuthInfo;
                            }
                        } else if (this.isUsingNewFirstCard()) {
                            const cardData = {
                                cardHolderName: $(' #tuna_credit_card_holder').val(),
                                cardNumber: this.onlyNumbers($(' #tuna_credit_card_number').val()),
                                expirationMonth: parseInt($(' #tuna_credit_card_expiration_month').val()),
                                expirationYear: parseInt($(' #tuna_credit_card_expiration_year').val()),
                                cvv: $(' #tuna_credit_card_code').val()
                            };
                            firstCreditCardData = await this.tokenizeCardData(cardData);
                            firstAuthInfo = firstCreditCardData ? firstCreditCardData.authenticationInformation : null;
                        }

                        if (!firstCreditCardData) {
                            alert({
                                title: $.mage.__('Algo deu errado'),
                                content: $.mage.__('Ocorreu um erro no processamento. Por favor, tente novamente')
                            });
                            return;
                        }

                        if (this.isUsingSecondSavedCard()) {
                            const savedResult = await this.getSavedCardDataByIndex(2);
                            secondCreditCarData = savedResult ? savedResult.cardData : null;
                            secondAuthInfo = savedResult ? savedResult.authenticationInformation : null;
                            if (secondCreditCarData && secondAuthInfo) {
                                secondCreditCarData.authenticationInformation = secondAuthInfo;
                            }
                        } else if (this.isUsingNewSecondCard()) {
                            const cardData = {
                                cardHolderName: $(' #tuna_second_credit_card_holder').val(),
                                cardNumber: this.onlyNumbers($(' #tuna_second_credit_card_number').val()),
                                expirationMonth: parseInt($(' #tuna_second_credit_card_expiration_month').val()),
                                expirationYear: parseInt($(' #tuna_second_credit_card_expiration_year').val()),
                                cvv: $(' #tuna_second_credit_card_code').val()
                            };
                            secondCreditCarData = await this.tokenizeCardData(cardData);
                            secondAuthInfo = secondCreditCarData ? secondCreditCarData.authenticationInformation : null;
                        }

                        if (!secondCreditCarData) {
                            alert({
                                title: $.mage.__('Algo deu errado'),
                                content: $.mage.__('Ocorreu um erro no processamento. Por favor, tente novamente')
                            });
                            return;
                        }

                        firstCreditCardData.amount = parseFloat($(" #tuna_first_credit_card_value").val().replace(',', '.')).toFixed(2);
                        firstCreditCardData.installments = parseInt($(' #tuna_first_credit_card_installments option:selected').val());

                        secondCreditCarData.amount = parseFloat($(" #tuna_second_credit_card_value").val().replace(',', '.')).toFixed(2);
                        secondCreditCarData.installments = parseInt($(' #tuna_second_credit_card_installments option:selected').val());

                        if (is3dsEnabled) {
                            // Saved-card bind may not return authenticationInformation,
                            // but the backend Init can still return a 3DS challenge.
                            // Always let the backend drive the 3DS flow via handle3dsAfterPlaceOrder.
                            const authInfo = firstAuthInfo || secondAuthInfo;
                            if (authInfo) {
                                collect3DSDeviceData(authInfo, function () {
                                    self.endOrder(self, firstCreditCardData, secondCreditCarData, paymentData, messageContainer, false, false, false, false, true);
                                });
                            } else {
                                self.endOrder(self, firstCreditCardData, secondCreditCarData, paymentData, messageContainer, false, false, false, false, true);
                            }
                            return;
                        }

                        self.endOrder(self, firstCreditCardData, secondCreditCarData, paymentData, messageContainer);
                    } else if (this.isUsingFirstSavedCard()) {
                        const savedResult = await this.getSavedCardDataByIndex(1);
                        let creditCardData = savedResult ? savedResult.cardData : null;
                        let authInfo = savedResult ? savedResult.authenticationInformation : null;
                        if (creditCardData && authInfo) {
                            creditCardData.authenticationInformation = authInfo;
                        }

                        if (creditCardData) {
                            creditCardData.amount = getOrderTotal();
                            creditCardData.installments = parseInt($(' #tuna_credit_card_installments').val() || "1");

                            if (is3dsEnabled) {
                                // Saved-card bind may not return authenticationInformation,
                                // but the backend Init can still return a 3DS challenge.
                                // Always let the backend drive the 3DS flow via handle3dsAfterPlaceOrder.
                                if (authInfo) {
                                    collect3DSDeviceData(authInfo, function () {
                                        self.endOrder(self, creditCardData, null, paymentData, messageContainer, false, false, false, false, true);
                                    });
                                } else {
                                    self.endOrder(self, creditCardData, null, paymentData, messageContainer, false, false, false, false, true);
                                }
                                return;
                            }

                            self.endOrder(self, creditCardData, null, paymentData, messageContainer);
                        } else {
                            alert({
                                title: $.mage.__('Algo deu errado'),
                                content: $.mage.__('Ocorreu um erro no processamento. Por favor, tente novamente')
                            });
                            return;
                        }

                    } else {
                        let cardData = {
                            cardHolderName: $(' #tuna_credit_card_holder').val(),
                            cardNumber: this.onlyNumbers($(' #tuna_credit_card_number').val()),
                            expirationMonth: parseInt($(' #tuna_credit_card_expiration_month').val()),
                            expirationYear: parseInt($(' #tuna_credit_card_expiration_year').val()),
                            cvv: $(' #tuna_credit_card_code').val()
                        };

                        const creditCardData = await this.tokenizeCardData(cardData);

                        if (creditCardData) {
                            creditCardData.installments = parseInt($(' #tuna_credit_card_installments').val() || "1");
                            creditCardData.amount = getOrderTotal();

                            if (is3dsEnabled) {
                                const placeOrderAfterDeviceData = function () {
                                    self.endOrder(self, creditCardData, null, paymentData, messageContainer, false, false, false, false, true);
                                };
                                if (creditCardData.authenticationInformation) {
                                    collect3DSDeviceData(creditCardData.authenticationInformation, placeOrderAfterDeviceData);
                                } else {
                                    placeOrderAfterDeviceData();
                                }
                                return;
                            }

                            self.endOrder(self, creditCardData, null, paymentData, messageContainer);
                        } else {
                            alert({
                                title: $.mage.__('Algo deu errado'),
                                content: $.mage.__('Ocorreu um erro no processamento. Por favor, tente novamente')
                            });
                            return;
                        }
                    }
                } else {
                    let validationLabels = [
                        "secondHolderInvalidInfo", "holderInvalidInfo", "cpfInvalidInfo", "cvvSavedInvalidInfo",
                        "secondCreditCardInvalidInfo", "creditCardInvalidInfo", "secondValidityDateInvalidInfo",
                        "validityDateInvalidInfo", "secondCvvInvalidInfo", "cvvInvalidInfo", "secondNoCreditCardSelected",
                        "noCreditCardSelected", "installmentsInvalidInfo"];

                    validationLabels.forEach(fieldID => {
                        $(" #" + fieldID).hide();
                    });

                    $(" #" + fieldCheckResponse).show();
                }
            },
        });
    }
);
