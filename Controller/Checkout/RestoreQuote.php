<?php

namespace Tuna\TunaGateway\Controller\Checkout;

use Magento\Framework\App\Action\Action;
use Magento\Framework\App\Action\Context;
use Magento\Framework\Controller\Result\JsonFactory;
use Magento\Sales\Model\OrderFactory;
use Magento\Checkout\Model\Session as CheckoutSession;
use Tuna\TunaGateway\Helper\OrderStatusResolver;

class RestoreQuote extends Action
{
    protected $resultJsonFactory;
    protected $orderFactory;
    protected $checkoutSession;
    protected $orderStatusResolver;

    public function __construct(
        Context $context,
        JsonFactory $resultJsonFactory,
        OrderFactory $orderFactory,
        CheckoutSession $checkoutSession,
        OrderStatusResolver $orderStatusResolver
    ) {
        parent::__construct($context);
        $this->resultJsonFactory = $resultJsonFactory;
        $this->orderFactory = $orderFactory;
        $this->checkoutSession = $checkoutSession;
        $this->orderStatusResolver = $orderStatusResolver;
    }

    public function execute()
    {
        $result = $this->resultJsonFactory->create();

        // Restore the quote from the current checkout session without trusting frontend order_id.
        $order = $this->checkoutSession->getLastRealOrder();
        if (!$order || !$order->getId()) {
            return $result->setData([
                'success' => false,
                'message' => __('Nenhum pedido encontrado para esta sessão.'),
            ]);
        }

        try {
            // Cancel the pending 3DS order so it can be recreated later
            $this->orderStatusResolver->apply($order, 'tuna_Cancelled', true, false);
            $order->save();

            // Force a fresh Tuna session on the next checkout load so the restored
            // quote does not reuse a session/partnerUniqueID tied to the cancelled order.
            $this->checkoutSession->setTunaGatewaySessionId(null);
            $this->checkoutSession->setTunaGatewaySessionCreatedAt(null);

            // Restore the quote to the checkout session
            $this->checkoutSession->restoreQuote();

            return $result->setData([
                'success' => true,
                'message' => __('Carrinho restaurado.'),
                'redirectUrl' => $this->_url->getUrl('checkout'),
            ]);
        } catch (\Exception $e) {
            return $result->setData([
                'success' => false,
                'message' => __('Erro ao restaurar o carrinho: %1', $e->getMessage()),
            ]);
        }
    }
}
