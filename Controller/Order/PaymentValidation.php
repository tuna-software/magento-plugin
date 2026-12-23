<?php

namespace Tuna\TunaGateway\Controller\Order;

use Magento\Framework\App\Action\Action;
use Magento\Framework\App\Action\Context;
use \Magento\Framework\App\Config\ScopeConfigInterface as ScopeConfig;
use Magento\Framework\Serialize\Serializer\Json;
use Magento\Framework\Session\SessionManager;
use Magento\Framework\View\Result\PageFactory;
use Magento\Sales\Model\Service\InvoiceService;
use Magento\Framework\DB\Transaction;
use Magento\Framework\HTTP\ClientInterface as CurlClient;
use Magento\Sales\Model\Order\Email\Sender\InvoiceSender;
use Magento\Sales\Model\Order;
use Tuna\TunaGateway\Helper\OrderFinancialReconciler;
use Tuna\TunaGateway\Helper\OrderStatusResolver;
use Tuna\TunaGateway\Helper\TunaDebugLogger;

class PaymentValidation extends Action
{
    protected $_pageFactory;
    protected $_session;
    protected $curl;
    protected $_tunaEndpointDomain;
    protected $invoiceService;
    protected $transaction;
    protected $jsonHelper;
    protected $scopeConfig;
    protected $curlClient;
    protected $invoiceSender;
    protected $orderStatusResolver;
    protected $tunaDebugLogger;
    protected $orderFinancialReconciler;

    public function __construct(
        Context        $context,
        PageFactory    $pageFactory,
        SessionManager $sessionManager,
        CurlClient $curlClient,
        Json           $jsonHelper,
        ScopeConfig    $scopeConfig,
        InvoiceService $invoiceService,
        InvoiceSender  $invoiceSender,
        Transaction    $transaction,
        OrderStatusResolver $orderStatusResolver,
        TunaDebugLogger $tunaDebugLogger,
        OrderFinancialReconciler $orderFinancialReconciler
    )
    {
        $this->scopeConfig = $scopeConfig;
        $this->_pageFactory = $pageFactory;
        $this->_session = $sessionManager;
        $this->curlClient = $curlClient;
        $this->jsonHelper = $jsonHelper;
        if ($this->scopeConfig->getValue('payment/tuna_payment/options/endpoint_config') == 'production') {
            $this->_tunaEndpointDomain = 'https://engine.tunagateway.com/api/Payment/Status';
        } else {
            $this->_tunaEndpointDomain = 'https://sandbox.tuna-demo.uy/api/Payment/Status';
        }
        $this->invoiceService = $invoiceService;
        $this->transaction = $transaction;
        $this->invoiceSender = $invoiceSender;
        $this->orderStatusResolver = $orderStatusResolver;
        $this->tunaDebugLogger = $tunaDebugLogger;
        $this->orderFinancialReconciler = $orderFinancialReconciler;
        return parent::__construct($context);
    }

    public function execute()
    {
        $orderID = $this->getRequest()->getParam('partnerUniqueId');
        $this->tunaDebugLogger->log('status.validation.request', [
            'method' => $this->getRequest()->getMethod(),
            'orderId' => $orderID,
        ]);

        if ($orderID == null) {
            $this->respond('ERROR - partneruniqueid parameter not found.', $orderID);
        }

        $order = $this->_objectManager->create('Magento\Sales\Model\Order')->loadByIncrementId($orderID);
        if (!$order || !$order->getId()) {
            $this->respond('ERROR - order not found.', $orderID);
        }
        $url = $this->_tunaEndpointDomain;
        $configuredAppKey = (string)$this->scopeConfig->getValue('payment/tuna_payment/credentials/appKey');
        $engineAppToken = $this->extractGuid($configuredAppKey);
        $cItem = [
            "PartnerUniqueID" => $orderID . "",
            "PaymentDate" => date('Y-m-d', strtotime($order->getCreatedAt()) + 19800)
        ];

        $requestBody = $this->jsonHelper->serialize($cItem);

        $this->curlClient->addHeader("Content-Type", "application/json");
        $this->curlClient->addHeader("x-tuna-apptoken", $configuredAppKey);
        $partnerAccount = (string)$this->scopeConfig->getValue('payment/tuna_payment/credentials/partner_account');
        $this->curlClient->addHeader("x-tuna-account", $partnerAccount);
        $this->tunaDebugLogger->log('payment.status.request', [
            'orderId' => $orderID,
            'endpoint' => $url,
            'method' => 'POST',
            'headers' => [
                'Content-Type' => 'application/json',
                'x-tuna-apptoken' => $configuredAppKey,
                'x-tuna-account' => $partnerAccount,
            ],
            'body' => $requestBody,
        ]);
        try {
            $this->curlClient->post($url, $requestBody);
            $responseBody = $this->curlClient->getBody();
        } catch (\Throwable $exception) {
            $this->tunaDebugLogger->log('payment.status.error', [
                'orderId' => $orderID,
                'endpoint' => $url,
                'exception' => get_class($exception),
            ]);
            $this->tunaDebugLogger->log('status.validation.error', [
                'orderId' => $orderID,
                'exception' => get_class($exception),
            ]);
            throw $exception;
        }
        $this->tunaDebugLogger->log('payment.status.response', [
            'orderId' => $orderID,
            'endpoint' => $url,
            'httpStatus' => method_exists($this->curlClient, 'getStatus') ? $this->curlClient->getStatus() : null,
            'body' => $responseBody,
        ]);

        /* convert JSON to Array */
        try {
            $response = $this->jsonHelper->unserialize($responseBody);
        } catch (\InvalidArgumentException $e) {
            $response = [];
        }
        if (!is_array($response)) {
            $response = [];
        }
        $response = $this->normalizeResponseKeys($response);
        $status = (string)($response["status"] ?? '');
        $responseCode = (string)($response["code"] ?? '');

        $clientResponse = 'WAIT';
        if ($responseCode == "-1") {
            // code -1 costuma indicar resposta vazia/erro técnico; não assumir cancelamento automaticamente.
        } else {
            switch ($status . '') {
                case '4':
                    $this->orderFinancialReconciler->synchronizeCancellationTotals($order, $response);
                    $this->applyFinalStatus($order, 'tuna_Denied');
                    $clientResponse = 'OK1';
                    break;
                case '-1':
                case 'N':
                    $this->orderFinancialReconciler->synchronizeCancellationTotals($order, $response);
                    $this->applyFinalStatus($order, 'tuna_Cancelled');
                    $clientResponse = 'OK1';
                    break;
                case '5':
                    $this->orderFinancialReconciler->synchronizeCancellationTotals($order, $response);
                    $this->applyFinalStatus($order, 'tuna_Cancelled');
                    $clientResponse = 'OK1';
                    break;
                case '7':
                    $this->orderFinancialReconciler->synchronizePaidTotals($order, $response);
                    $this->orderFinancialReconciler->createRefundCreditmemo($order, $response, true, 'chargeback');
                    $this->applyFinalStatus($order, 'tuna_Chargeback');
                    $clientResponse = 'OK1';
                    break;
                case '3':
                    $this->orderFinancialReconciler->synchronizePaidTotals($order, $response);
                    $this->orderFinancialReconciler->createRefundCreditmemo($order, $response, true, 'refund');
                    $this->applyFinalStatus($order, 'tuna_Refunded');
                    $clientResponse = 'OK1';
                    break;
                case '6':
                    $this->orderFinancialReconciler->synchronizeCancellationTotals($order, $response);
                    $this->applyFinalStatus($order, 'tuna_Expired');
                    $clientResponse = 'OK1';
                    break;
                case 'A':
                    $this->orderFinancialReconciler->synchronizeCancellationTotals($order, $response);
                    $this->applyFinalStatus($order, 'tuna_Error');
                    $clientResponse = 'OK1';
                    break;
                case 'B':
                    $this->orderFinancialReconciler->synchronizeCancellationTotals($order, $response);
                    $this->applyFinalStatus($order, 'tuna_RedFlag');
                    $clientResponse = 'OK1';
                    break;
                case 'E':
                    $this->orderFinancialReconciler->synchronizeCancellationTotals($order, $response);
                    $this->applyFinalStatus($order, 'tuna_DeniedAntiFraud');
                    $clientResponse = 'OK1';
                    break;
                case '9':
                    if ($this->orderFinancialReconciler->hasPartialRefundMetadata($response)) {
                        $this->orderFinancialReconciler->synchronizePaidTotals($order, $response);
                        $this->orderFinancialReconciler->createRefundCreditmemo(
                            $order,
                            $response,
                            false,
                            'partial_refund'
                        );
                        $this->applyFinalStatus($order, 'tuna_PartialCancel');
                        $clientResponse = 'OK1';
                    }
                    break;
                case '8':
                case '2':
                    if ($this->scopeConfig->getValue('payment/tuna_payment/options/auto_invoice') == "1") {
                        if ($order->canInvoice()) {
                            $invoice = $this->invoiceService->prepareInvoice($order);
                            $invoice->register();
                            $invoice->save();
                            try {
                                $transactionSave = $this->transaction
                                    ->addObject($invoice)
                                    ->addObject($invoice->getOrder());
                                $transactionSave->save();

                                $this->invoiceSender->send($invoice);
                                $order->addCommentToStatusHistory(
                                    __('Usuário notificado sobre o pedido #%1.', $invoice->getId())
                                )->setIsCustomerNotified(true)->save();
                            } catch (\Exception $e) {
                            }
                        }
                    }
                    $clientResponse = 'OK1';
                    $this->orderFinancialReconciler->synchronizePaidTotals($order, $response);
                    $this->orderStatusResolver->apply(
                        $order,
                        $status === '8' ? 'tuna_MoneyReceived' : 'tuna_Captured',
                        true,
                        true
                    );
                    $order->save();
                    break;
                case '0':
                case '1':
                case 'C':
                case 'P':
                case 'D':
                default:
                    break;
            }
        }
        $this->respond($clientResponse, $orderID);
    }

    private function applyFinalStatus(Order $order, string $tunaStatus): void
    {
        $resolved = $this->orderStatusResolver->resolve($tunaStatus);
        if ($order->getStatus() !== $resolved['status'] || $order->getState() !== $resolved['state']) {
            $this->orderStatusResolver->apply($order, $tunaStatus, true, true);
            $order->save();
        }
    }

    private function respond(string $body, $orderId): void
    {
        $this->tunaDebugLogger->log('status.validation.response', [
            'orderId' => $orderId,
            'body' => $body,
        ]);
        echo $body;
        exit;
    }

    private function normalizeResponseKeys($data)
    {
        if (!is_array($data)) {
            return $data;
        }

        $normalized = [];
        foreach ($data as $key => $value) {
            $normalizedKey = is_string($key) ? strtolower($key) : $key;
            $normalized[$normalizedKey] = $this->normalizeResponseKeys($value);
        }

        return $normalized;
    }

    private function extractGuid($value)
    {
        $candidate = trim((string)$value);
        if ($candidate === '') {
            return null;
        }

        if (preg_match('/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/', $candidate)) {
            return $candidate;
        }

        if (preg_match('/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})/', $candidate, $matches)) {
            return $matches[1];
        }

        return null;
    }

    private function session()
    {
        return (object)$this->_objectManager->create('Magento\Framework\Session\SessionManager')->getData(
            'tuna_payment'
        );
    }
}

