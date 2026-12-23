<?php

namespace Tuna\TunaGateway\Block;

use Magento\Sales\Model\Order;
use Magento\Customer\Model\Context;

class CheckoutSuccess extends \Magento\Framework\View\Element\Template
{
    /**
     * Initialize data and prepare it for output
     *
     * @var \Magento\Checkout\Model\Session
     */
    protected $_checkoutSession;

    /**
     * @var \Magento\Framework\Escaper
     */
    protected $_escaper;

    /**
     * @param \Magento\Framework\View\Element\Template\Context $context
     * @param \Magento\Checkout\Model\Session $checkoutSession
     * @param \Magento\Sales\Model\Order\Config $orderConfig
     * @param \Magento\Framework\App\Http\Context $httpContext
     * @param array $data
     */
    public function __construct(
        \Magento\Framework\View\Element\Template\Context $context,
        \Magento\Checkout\Model\Session $checkoutSession,
        \Magento\Sales\Model\Order\Config $orderConfig,
        \Magento\Framework\App\Http\Context $httpContext,
        array $data = []
    ) {
        parent::__construct($context, $data);
        $this->_checkoutSession = $checkoutSession;
        $this->_orderConfig = $orderConfig;
        $this->_isScopePrivate = true;
        $this->httpContext = $httpContext;
        $this->_escaper = $context->getEscaper();
    }

    /**
     * Retrieve the last placed order.
     *
     * @return Order|null
     */
    protected function getOrder()
    {
        return $this->_checkoutSession->getLastRealOrder();
    }

    /**
     * @return bool
     */
    public function getIsPending3DS()
    {
        $order = $this->getOrder();
        if (!$order || !$order->getId()) {
            return false;
        }
        return $order->getStatus() === 'tuna_Pending3DS';
    }

    /**
     * Expose raw order status for debugging on the success page.
     *
     * @return string
     */
    public function getDebugOrderStatus()
    {
        $order = $this->getOrder();
        if (!$order || !$order->getId()) {
            return 'no-order';
        }
        return (string)$order->getStatus();
    }

    /**
     * @return string|null
     */
    public function getThreeDSInfo()
    {
        $order = $this->getOrder();
        if (!$order || !$order->getId()) {
            return null;
        }
        $info = $order->getPayment()->getAdditionalInformation('tuna_3ds_info');
        return is_string($info) ? $info : null;
    }

    /**
     * @return string|null
     */
    public function getThreeDSMethodID()
    {
        $order = $this->getOrder();
        if (!$order || !$order->getId()) {
            return null;
        }
        return $order->getPayment()->getAdditionalInformation('tuna_3ds_method_id');
    }

    /**
     * @return string|null
     */
    public function getThreeDSPaymentKey()
    {
        $order = $this->getOrder();
        if (!$order || !$order->getId()) {
            return null;
        }
        return $order->getPayment()->getAdditionalInformation('tuna_3ds_payment_key');
    }

    /**
     * @return string
     */
    public function getThreeDSInfoJson()
    {
        $info = $this->getThreeDSInfo();
        return $info !== null ? $info : '{}';
    }

    /**
     * Retrieve the Tuna session ID stored in the order payment.
     *
     * @return string
     */
    public function getSessionId()
    {
        $order = $this->getOrder();
        if (!$order || !$order->getId()) {
            return '';
        }
        $sessionId = $order->getPayment()->getAdditionalInformation('session_id');
        return is_string($sessionId) ? $sessionId : '';
    }

    /**
     * Return the Tuna environment to initialize the SDK on the success page.
     *
     * @return string
     */
    public function getTunaEnv()
    {
        $order = $this->getOrder();
        if (!$order || !$order->getId()) {
            return 'sandbox';
        }
        $endpoint = (string)$order->getPayment()->getAdditionalInformation('tuna_endpoint_config');
        return $endpoint === 'production' ? 'production' : 'sandbox';
    }

    /**
     * @return string
     */
    public function getThreeDSMethodIDEscaped()
    {
        $value = $this->getThreeDSMethodID();
        return $value !== null ? $this->_escaper->escapeHtml((string)$value) : '';
    }

    /**
     * @return string
     */
    public function getThreeDSPaymentKeyEscaped()
    {
        $value = $this->getThreeDSPaymentKey();
        return $value !== null ? $this->_escaper->escapeHtml((string)$value) : '';
    }
}
