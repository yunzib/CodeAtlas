// SPDX-License-Identifier: GPL-2.0
#include <linux/module.h>
#include <linux/platform_device.h>

#define pr_fmt(fmt) KBUILD_MODNAME ": " fmt

struct foo_priv {
	struct device *dev;
	struct clk *clk;
	u8 regs __packed;
};

static int foo_enable(struct foo_priv *priv)
{
	return 0;
}

static irqreturn_t foo_irq(int irq, void __iomem *dev_id)
{
	return IRQ_HANDLED;
}

static ssize_t foo_show(struct device *dev, struct device_attribute *attr, char *buf)
{
	return 0;
}
static DEVICE_ATTR_RO(foo);
static DEVICE_ATTR_RW(foo_rw);

static const struct of_device_id foo_of_match[] = {
	{ .compatible = "vendor,foo" },
	{ }
};

static int foo_probe(struct platform_device *pdev)
{
	struct foo_priv *priv;
	int ret;

	priv = devm_kzalloc(&pdev->dev, sizeof(*priv), GFP_KERNEL);
	if (!priv)
		return -ENOMEM;

	priv->clk = devm_clk_get(&pdev->dev, NULL);
	ret = foo_enable(priv);
	clk_register(NULL, "foo", &(struct clk_init_data){ .name = "foo" });
	return ret;
}

static int foo_remove(struct platform_device *pdev)
{
	return 0;
}

static struct platform_driver foo_driver = {
	.probe = foo_probe,
	.remove = foo_remove,
};
module_platform_driver(foo_driver);

static int __init foo_init(void)
{
	return platform_driver_register(&foo_driver);
}
late_initcall(foo_init);

static void __exit foo_exit(void)
{
	platform_driver_unregister(&foo_driver);
}
module_exit(foo_exit);
MODULE_LICENSE("GPL");

void __iomem *foo_map(unsigned long addr)
{
	return NULL;
}

static struct foo_priv foo_default __initdata;
static int foo_debug __read_mostly;
static u32 foo_bank __aligned(64);
static struct clk_hw_onecell_data *foo_data __free(kfree) = NULL;

static long foo_ioctl(struct file *file, unsigned int cmd, unsigned long arg) __printf(2, 3);

static struct foo_desc {
	unsigned int nr;
} foo_descs __initconst = { .nr = 1 };
CPU_METHOD_OF_DECLARE(FOO, "foo", &foo_descs);

SYSCALL_DEFINE0(foo_sys)
{
	return 0;
}

static struct clk_init_data foo_init_data = {
	.name = "foo",
};
