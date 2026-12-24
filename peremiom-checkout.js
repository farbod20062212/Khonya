
const plans = document.querySelectorAll(".plan");

const planName = document.getElementById("plan-name");
const planDuration = document.getElementById("plan-duration");
const planPrice = document.getElementById("plan-price");
const totalPrice = document.getElementById("total-price");
const payButton = document.getElementById("pay-btn");

const formatter = new Intl.NumberFormat("fa-IR");

plans.forEach(function(plan) {

    const button = plan.querySelector(".select-btn");

    button.addEventListener("click", function() {

        const name = plan.dataset.name;
        const price = Number(plan.dataset.price);
        const duration = plan.dataset.duration;

        plans.forEach(function(item) {
            item.classList.remove("selected");
        });

        plan.classList.add("selected");

        planName.textContent = name;
        planDuration.textContent = duration + " روز";

        planPrice.textContent = formatter.format(price) + " تومان";
        totalPrice.textContent = formatter.format(price) + " تومان";

        payButton.disabled = false;

    });

});

payButton.addEventListener("click", function() {

    alert("پرداخت واقعی هنوز فعال نیست. برای ثبت وضعیت پرداخت باید یک درگاه پرداخت امن متصل شود.");

});
