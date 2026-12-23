<?php

namespace Tuna\TunaGateway\Setup;

use Magento\Framework\Setup\UpgradeDataInterface;
use Magento\Framework\Setup\ModuleContextInterface;
use Magento\Framework\Setup\ModuleDataSetupInterface;

class UpgradeData implements UpgradeDataInterface
{
    /**
     * Upgrades DB data for a module
     *
     * @param ModuleDataSetupInterface $setup
     * @param ModuleContextInterface $context
     * @return void
     */
    public function upgrade(ModuleDataSetupInterface $setup, ModuleContextInterface $context)
    {
        $setup->startSetup();

        if (version_compare($context->getVersion(), '1.1.1', '<')) {
            $this->addPending3DSStatus($setup);
        }

        $setup->endSetup();
    }

    /**
     * Add tuna_Pending3DS status for stores upgrading from versions before 1.1.1
     *
     * @param ModuleDataSetupInterface $setup
     * @return void
     */
    private function addPending3DSStatus(ModuleDataSetupInterface $setup)
    {
        $connection = $setup->getConnection();
        $statusTable = $setup->getTable('sales_order_status');
        $stateTable = $setup->getTable('sales_order_status_state');

        $statusCode = 'tuna_Pending3DS';
        $label = __('Aguardando validação 3DS');

        // Only insert if the status does not already exist
        $existing = $connection->fetchOne(
            $connection->select()
                ->from($statusTable, 'status')
                ->where('status = ?', $statusCode)
        );

        if (!$existing) {
            $connection->insertArray(
                $statusTable,
                ['status', 'label'],
                [['status' => $statusCode, 'label' => $label]]
            );

            $connection->insertArray(
                $stateTable,
                ['status', 'state', 'is_default', 'visible_on_front'],
                [['status' => $statusCode, 'state' => 'processing', 'is_default' => 0, 'visible_on_front' => '1']]
            );
        }
    }
}
