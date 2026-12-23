<?php

namespace Tuna\TunaGateway\Controller\Checkout;

use Magento\Framework\App\Action\Action;
use Magento\Framework\App\Action\Context;
use Magento\Framework\Controller\Result\JsonFactory;
use Magento\Sales\Model\OrderFactory;
use Magento\Checkout\Model\Session as CheckoutSession;
use Magento\Framework\App\Config\ScopeConfigInterface;

class Get3dsStatus extends Action
{
    protected $resultJsonFactory;
    protected $orderFactory;
    protected $checkoutSession;
    protected $scopeConfig;

    public function __construct(
        Context $context,
        JsonFactory $resultJsonFactory,
        OrderFactory $orderFactory,
        CheckoutSession $checkoutSession,
        ScopeConfigInterface $scopeConfig
    ) {
        parent::__construct($context);
        $this->resultJsonFactory = $resultJsonFactory;
        $this->orderFactory = $orderFactory;
        $this->checkoutSession = $checkoutSession;
        $this->scopeConfig = $scopeConfig;
    }

    public function execute()
    {
        $result = $this->resultJsonFactory->create();

        // Use the order placed in the current checkout session instead of relying on frontend data.
        $order = $this->checkoutSession->getLastRealOrder();
        if (!$order || !$order->getId()) {
            return $result->setData([
                'error' => true,
                'message' => __('Nenhum pedido encontrado para esta sessão.'),
                'needs3ds' => false,
            ]);
        }

        $orderId = $order->getIncrementId();
        $payment = $order->getPayment();
        if (!$payment) {
            return $result->setData([
                'error' => true,
                'message' => __('Pagamento não encontrado.'),
                'needs3ds' => false,
            ]);
        }

        $additionalInfo = $payment->getAdditionalInformation() ?: [];
        $threeDSInfoJson = $additionalInfo['tuna_3ds_info'] ?? null;
        $methodId = $additionalInfo['tuna_3ds_method_id'] ?? null;
        $paymentKey = $additionalInfo['tuna_3ds_payment_key'] ?? null;
        $endpointConfig = $additionalInfo['tuna_endpoint_config'] ?? $this->scopeConfig->getValue('payment/tuna_payment/options/endpoint_config');
        $sessionId = $additionalInfo['tuna_3ds_session_id'] ?? $additionalInfo['session_id'] ?? '';

        if ($order->getStatus() === 'tuna_Pending3DS' && !empty($threeDSInfoJson)) {
            return $result->setData([
                'error' => false,
                'needs3ds' => true,
                'threeDSInfo' => json_decode($threeDSInfoJson, true),
                'methodID' => $methodId,
                'paymentKey' => $paymentKey,
                'sessionId' => $sessionId,
                'env' => $endpointConfig === 'production' ? 'production' : 'sandbox',
                'orderId' => $orderId,
            ]);
        }

        return $result->setData([
            'error' => false,
            'needs3ds' => false,
            'orderId' => $orderId,
            'orderStatus' => $order->getStatus(),
        ]);
    }
}
