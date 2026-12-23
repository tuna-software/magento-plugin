<?php

namespace Tuna\TunaGateway\Model\Payment;

use Magento\Checkout\Model\ConfigProviderInterface;
use Magento\Framework\App\Config\ScopeConfigInterface as ScopeConfig;
use Magento\Payment\Helper\Data as PaymentHelper;
use Magento\Framework\Session\SessionManagerInterface as CoreSession;
use Magento\Framework\HTTP\Client\Curl;


class TunaProvider implements ConfigProviderInterface
{
    /**
     * @var \Magento\Framework\App\Config\ScopeConfigInterface
     */
    protected $scopeConfig;

    /**
     * @var \Magento\Framework\Session\SessionManager
     */
    protected $_session;

    /**
     * @var string
     */
    protected $_tunaEndpointDomain;

    /**
     * @var \Magento\Directory\Api\CountryInformationAcquirerInterface
     */
    protected $countryInformationAcquirer;

    /**
     * @var CoreSession
     */
    protected $_coreSession;

    /**
     * @var \Magento\Framework\HTTP\Adapter\CurlFactory
     */
    protected $curlFactory;

    /**
     * @var \Magento\Framework\Json\Helper\Data
     */
    protected $jsonHelper;

    /**
     * @var \Magento\Checkout\Model\Session
     */
    protected $checkoutSession;

    /**
     * @var \Magento\Payment\Model\MethodInterface
     */
    protected $tunaPaymentMethod;

    /**
     * first config value config path
     */
    const CONFIG_KEY = 'payment/tunagateway/tokenid';
    const PAYMENT_METHOD_CODE = 'tuna';
    /**
     * @param ScopeConfig $scopeConfig
     */
    public function __construct(
        ScopeConfig $scopeConfig,
        \Magento\Framework\Session\SessionManager $sessionManager,
        \Magento\Checkout\Model\Session $checkoutSession,
        \Magento\Framework\HTTP\Adapter\CurlFactory $curlFactory,
        \Magento\Framework\Json\Helper\Data $jsonHelper,
        PaymentHelper $helper,
        \Magento\Directory\Api\CountryInformationAcquirerInterface $countryInformationAcquirer,
        CoreSession $coreSession
    ) {
        $this->scopeConfig = $scopeConfig;
        $this->_session = $sessionManager;
        $this->curlFactory = $curlFactory;
        $this->jsonHelper = $jsonHelper;
        $this->checkoutSession = $checkoutSession;
        $this->tunaPaymentMethod = $helper->getMethodInstance(self::PAYMENT_METHOD_CODE);
        $this->countryInformationAcquirer = $countryInformationAcquirer;
        if ($this->scopeConfig->getValue('payment/tuna_payment/options/endpoint_config') == 'production'){
            $this->_tunaEndpointDomain = 'tunagateway.com';
          }else{
            $this->_tunaEndpointDomain = 'tuna-demo.uy';
        }
        $this->_coreSession = $coreSession;
    }
    public function getFee($totalInstallments)
    {
        $feeList = [];

        for($i = 1; $i <= $totalInstallments; $i++){
            $feeInput = $this->scopeConfig->getValue('payment/tuna_payment/credit_card/p'.$i);
            $fee = is_numeric($feeInput) ? (float) $feeInput : 0;
            $feeList[$i - 1] = $fee;
        }

        return $feeList;
    }
    /**
     * {@inheritdoc}
     */
    public function getConfig()
    {
        $tunaSessionID = null;
        $response = null;
        $tokenDomainUsed = $this->_tunaEndpointDomain;
        $url = 'https://token.' . $tokenDomainUsed . '/api/Token/NewSession';
        $countriesInfo = $this->countryInformationAcquirer->getCountriesInfo();
        $countries = [];
        foreach ($countriesInfo as $country) {
            // Get regions for this country:
            $regions = [];

            if ($availableRegions = $country->getAvailableRegions()) {
                foreach ($availableRegions as $region) {
                    $regions[] = [
                        'id'   => $region->getId(),
                        'code' => $region->getCode(),
                        'name' => $region->getName()
                    ];
                }
            }

            usort($regions, function($a, $b) {
                return strcmp($a["name"], $b["name"]);
            });

            $countries[] = [
                'id' => $country->getId(),
                'abbreviation' => $country->getTwoLetterAbbreviation(),
                'name'   => $country->getFullNameLocale(),
                'regions' => $regions
            ];
        }
        usort($countries, function ($a, $b) {
            $nameA = $a["name"] ?? '';
            $nameB = $b["name"] ?? '';
            return strcmp($nameA, $nameB);
        });

        $om = \Magento\Framework\App\ObjectManager::getInstance();
        $customerSession = $om->get('Magento\Customer\Model\Session');

        $this->_coreSession->start();
        $customerSessionID = $this->_coreSession->getCostumerID();

        $is3DSEnabled = $this->scopeConfig->getValue('payment/tuna_payment/options/enable_3ds') == '1';
        $partnerAccount = (string)$this->scopeConfig->getValue('payment/tuna_payment/credentials/partner_account');
        $quoteId = '';
        try {
            $quote = $this->checkoutSession->getQuote();
            if ($quote && $quote->getId()) {
                $quoteId = (string)$quote->getId();
            }
        } catch (\Exception $e) {
            $quoteId = '';
        }
        // Fallback to a unique identifier if no quote is available yet.
        if (empty($quoteId)) {
            $quoteId = uniqid('tuna_', true);
        }

        $billingAddresses = [];
        $customerSessionEmail = "";
        $customerSessionID = "";
        if ($customerSession->isLoggedIn()) {
            $customerSessionID = $customerSession->getCustomer()->getId() . '';
            $customerSessionEmail = $customerSession->getCustomer()->getEmail();
        }

        // The core session key "CostumerID" is unrelated to the current customer;
        // make sure we do not override the real customer data loaded above.
        $this->_coreSession->start();
        $this->_coreSession->setCostumerID($customerSessionID);

        // When 3DS is active, reuse a cached Tuna session for the current quote while
        // it is fresh; otherwise force a new session so the MPI does not reject a
        // partnerUniqueID that was already used for an expired/cancelled order.
        // IMPORTANT: always load saved cards using the customer data above, not the
        // coreSession value that is unrelated to the logged-in customer.
        $tunaSessionCreatedAt = $this->checkoutSession->getTunaGatewaySessionCreatedAt();
        $tunaSessionAgeMinutes = $tunaSessionCreatedAt ? (time() - strtotime($tunaSessionCreatedAt)) / 60 : null;
        $cachedTunaSessionID = $this->checkoutSession->getTunaGatewaySessionId();
        $cachedTunaSessionIs3dsTest = $this->checkoutSession->getTunaGatewaySessionIs3dsTest();
        if (in_array($cachedTunaSessionIs3dsTest, [true, 1, '1', 'true'], true)) {
            $cachedTunaSessionID = null;
            $this->checkoutSession->unsTunaGatewaySessionId();
            $this->checkoutSession->unsTunaGatewaySessionCreatedAt();
            $this->checkoutSession->unsTunaGatewaySessionIs3dsTest();
        }
        $savedCreditCards = null;
        if ($is3DSEnabled
            && !empty($cachedTunaSessionID)
            && (!is_numeric($tunaSessionAgeMinutes) || $tunaSessionAgeMinutes < 10)
        ) {
            // Session is still fresh; return it instead of creating a new one.
            $tunaSessionID = $cachedTunaSessionID;

            // Try to load saved cards for the cached session as well.
            if ($customerSession->isLoggedIn()) {
                $listUrl = 'https://token.' . $tokenDomainUsed . '/api/Token/List';
                $listItem = ["SessionId" => $tunaSessionID];
                try {
                    $listClient = new Curl();
                    $listClient->addHeader("Content-Type", "application/json");
                    $listClient->post($listUrl, json_encode($listItem));
                    $listResponseBody = $listClient->getBody();
                    $listResponse = $this->jsonHelper->jsonDecode($listResponseBody);
                    if (is_array($listResponse)
                        && isset($listResponse["code"])
                        && $listResponse["code"] == 1
                        && isset($listResponse["tokens"])
                    ) {
                        $savedCreditCards = $listResponse["tokens"];
                    }
                } catch (\Exception $e) {
                }
            }

            $config = [
                'payment' => [
                    'tunagateway' => [
                        'sessionid' => $tunaSessionID,
                        'useSandboxBundle' => $this->scopeConfig->getValue('payment/tuna_payment/options/endpoint_config') != 'production',
                        'savedCreditCards' => $savedCreditCards,
                        'customerId' => $customerSessionID,
                        'customerEmail' => $customerSessionEmail,
                        'is_user_logged_in' => $customerSession->isLoggedIn(),
                        'allow_boleto' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_boleto'),
                        'allow_crypto' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_crypto'),
                        'allow_pix' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_pix'),
                        'allow_link' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_link'),
                        'allow_googlepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_googlepay'),
                        'allow_applepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_applepay'),
                        'tuna_active' => '0',
                        'allow_card' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_card'),
                        'enable_3ds' => $this->scopeConfig->getValue('payment/tuna_payment/options/enable_3ds'),
                        'allow_pay_with_two_cards' => $this->scopeConfig->getValue('payment/tuna_payment/credit_card/allow_pay_with_two_cards'),
                        'minimum_installment_value' => $this->scopeConfig->getValue('payment/tuna_payment/credit_card/minimum_installment_value'),
                        'installments' =>  $this->scopeConfig->getValue('payment/tuna_payment/credit_card/installments'),
                        'feeList'=>$this->getFee($this->scopeConfig->getValue('payment/tuna_payment/credit_card/installments')),
                        'billingAddresses' => $billingAddresses,
                        'internalSessionID' =>  $this->_session->getSessionId(),
                        'title' => $this->scopeConfig->getValue('payment/tuna_payment/options/title'),
                        'title_credit' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_credit'),
                        'title_boleto' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_boleto'),
                        'title_pix' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_pix'),
                        'title_link' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_link'),
                        'title_crypto' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_crypto'),
                        'title_googlepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_googlepay'),
                        'title_applepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_applepay'),
                        'merchant_id_googlepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/merchant_id_googlepay'),
                        'merchant_name_googlepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/merchant_name_googlepay'),
                        'merchant_id_applepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/merchant_id_applepay')
                    ]
                ],
                'tuna_payment' => $this->tunaPaymentMethod->getStandardCheckoutPaymentUrl(),
                'countries' => $countries,
            ];
            return $config;
        }

        if ($customerSession->isLoggedIn()) {
            foreach ($customerSession->getCustomer()->getAddresses() as $address) {
                $addressB  = preg_split("/(\r\n|\n|\r)/", $address["street"]);
                $numberB = "";
                if (sizeof($addressB) > 1) {
                    $numberB = $addressB[1];
                }
                $complementB = "";
                if (sizeof($addressB) > 2) {
                    $complementB = $addressB[2];
                }
                $countryName = "";

                if($address["country_id"] != null){
                    foreach ($countries as &$c) {
                        if($c["id"] == $address["country_id"]){
                            $countryName = $c["name"];
                        }
                    }
                }

                array_push($billingAddresses, [
                    "Street" => $addressB[0],
                    "Number" => $numberB,
                    "Complement" => $complementB,
                    "City" => $address["city"],
                    "State" => $address["region"],
                    "CountryID" => $address["country_id"] != null ? $address["country_id"] : "BR",
                    "CountryName" => $countryName,
                    "PostalCode" => $address["postcode"],
                    "Phone" => $address["telephone"]
                ]);
            }
        }
        try {
            $cItem = [
                "Customer" => [
                    "ID" => $customerSessionID,
                    "Name" => $customerSessionEmail !== '' ? $customerSessionEmail : $customerSessionID,
                    "Email" => $customerSessionEmail,
                ]
            ];

            // When 3DS is active, Tuna requires extra session data so the MPI can tie
            // device-data collection, tokenization and the Init request together.
            if ($is3DSEnabled) {
                $cItem["PaymentAccount"] = $partnerAccount;
                $cItem["partneruniqueid"] = $quoteId;
                $cItem["PartnerID"] = 2;
            }

            $bodyJsonRequest = json_encode($cItem);

            /* Use Curl client */
            $httpClient = new Curl();
            $httpClient->addHeader("Content-Type", "application/json");
            $httpClient->addHeader("x-tuna-apptoken", (string)$this->scopeConfig->getValue('payment/tuna_payment/credentials/appKey'));
            $httpClient->addHeader("x-tuna-account", $partnerAccount);
            $httpClient->post($url, $bodyJsonRequest);
            $responseBody = $httpClient->getBody();

            /* Convert JSON to Array */
            $response = $this->jsonHelper->jsonDecode($responseBody);

            if (!is_array($response)) {
                $response = [];
            }

            $tunaSessionID = $response['sessionId']
                ?? $response['SessionId']
                ?? $response['sessionID']
                ?? $response['SessionID']
                ?? null;

            if (empty($tunaSessionID)) {
                $fallbackDomain = $tokenDomainUsed === 'tunagateway.com' ? 'tuna-demo.uy' : 'tunagateway.com';
                $fallbackUrl = 'https://token.' . $fallbackDomain . '/api/Token/NewSession';

                $fallbackClient = new Curl();
                $fallbackClient->addHeader("Content-Type", "application/json");
                $fallbackClient->addHeader("x-tuna-apptoken", (string)$this->scopeConfig->getValue('payment/tuna_payment/credentials/appKey'));
                $fallbackClient->addHeader("x-tuna-account", $partnerAccount);
                $fallbackClient->post($fallbackUrl, $bodyJsonRequest);
                $fallbackBody = $fallbackClient->getBody();
                $fallbackResponse = $this->jsonHelper->jsonDecode($fallbackBody);

                if (!is_array($fallbackResponse)) {
                    $fallbackResponse = [];
                }

                $fallbackSessionId = $fallbackResponse['sessionId']
                    ?? $fallbackResponse['SessionId']
                    ?? $fallbackResponse['sessionID']
                    ?? $fallbackResponse['SessionID']
                    ?? null;

                if (!empty($fallbackSessionId)) {
                    $tunaSessionID = $fallbackSessionId;
                    $tokenDomainUsed = $fallbackDomain;
                    $response = $fallbackResponse;
                }
            }
        }catch(\Exception $e)
        {
        }

        // Persist the freshly created session so it can be reused while fresh,
        // and cleared after a restore/cancel to avoid partnerUniqueID collisions.
        if (!empty($tunaSessionID)) {
            $this->checkoutSession->setTunaGatewaySessionId($tunaSessionID);
            $this->checkoutSession->setTunaGatewaySessionCreatedAt(date('Y-m-d H:i:s'));
            $this->checkoutSession->unsTunaGatewaySessionIs3dsTest();
        }

        if ($tunaSessionID !== null && $customerSession->isLoggedIn()) {
            $url = 'https://token.' . $tokenDomainUsed . '/api/Token/List';
            $cItem = [
                "SessionId" => $tunaSessionID
            ];
            $bodyJsonRequest = json_encode($cItem);

            try {
                $httpClient = new Curl();
                $httpClient->addHeader("Content-Type", "application/json");
                $httpClient->post($url, $bodyJsonRequest);
                $responseBody = $httpClient->getBody();

                $response = $this->jsonHelper->jsonDecode($responseBody);
                if (!is_array($response)) {
                    $response = [];
                }
            } catch (\Exception $e) {
            }
        }

        $config = [
            'payment' => [
                'tunagateway' => [
                    'sessionid' =>  $tunaSessionID,
                    'useSandboxBundle' => $this->scopeConfig->getValue('payment/tuna_payment/options/endpoint_config') != 'production',
                    'savedCreditCards' => ($response <> null && isset($response["code"]) && $response["code"] == 1 && isset($response["tokens"])) ? $response["tokens"] : null,
                    'customerId' => $customerSessionID,
                    'customerEmail' => $customerSessionEmail,
                    'is_user_logged_in' => $customerSession->isLoggedIn(),
                    'allow_boleto' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_boleto'),
                    'allow_crypto' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_crypto'),
                    'allow_pix' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_pix'),
                    'allow_link' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_link'),
                    'allow_googlepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_googlepay'),
                    'allow_applepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_applepay'),
                    'tuna_active' => '0',
                    'allow_card' => $this->scopeConfig->getValue('payment/tuna_payment/options/allow_card'),
                    'enable_3ds' => $this->scopeConfig->getValue('payment/tuna_payment/options/enable_3ds'),
                    'allow_pay_with_two_cards' => $this->scopeConfig->getValue('payment/tuna_payment/credit_card/allow_pay_with_two_cards'),
                    'minimum_installment_value' => $this->scopeConfig->getValue('payment/tuna_payment/credit_card/minimum_installment_value'),
                    'installments' =>  $this->scopeConfig->getValue('payment/tuna_payment/credit_card/installments'),
                    'feeList'=>$this->getFee($this->scopeConfig->getValue('payment/tuna_payment/credit_card/installments')),
                    'billingAddresses' => $billingAddresses,
                    'internalSessionID' =>  $this->_session->getSessionId(),
                    'title' => $this->scopeConfig->getValue('payment/tuna_payment/options/title'),
                    'title_credit' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_credit'),
                    'title_boleto' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_boleto'),
                    'title_pix' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_pix'),
                    'title_link' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_link'),
                    'title_crypto' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_crypto'),
                    'title_googlepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_googlepay'),
                    'title_applepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/title_applepay'),
                    'merchant_id_googlepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/merchant_id_googlepay'),
                    'merchant_name_googlepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/merchant_name_googlepay'),
                    'merchant_id_applepay' => $this->scopeConfig->getValue('payment/tuna_payment/options/merchant_id_applepay')
                ]
            ],
            'tuna_payment' => $this->tunaPaymentMethod->getStandardCheckoutPaymentUrl(),
            'countries' => $countries,
        ];
        return $config;
    }
}
