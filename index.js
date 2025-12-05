const express = require("express");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const cors = require("cors");
const app = express();
require("dotenv").config();
const stripe = require("stripe")(process.env.STRIPE_SECRET);
const admin = require("firebase-admin");
const crypto = require("crypto");

// Firebase Admin
var serviceAccount = require("./zap-shift-firebase-adminsdk-fbsvc.json");
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

// MongoDB
const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.chduhq7.mongodb.net/?appName=Cluster0`;
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

// Middleware
app.use(express.json());
app.use(cors());

// Generate Tracking ID
function generateTrackingId() {
  const prefix = "PRCL";
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const random = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}-${date}-${random}`;
}

// Verify Firebase Token
const verifyFBToken = async (req, res, next) => {
  const token = req.headers.authorization;
  if (!token) return res.status(401).send({ message: "unauthorized access" });

  try {
    const idToken = token.split(" ")[1];
    const decoded = await admin.auth().verifyIdToken(idToken);
    req.decoded_email = decoded.email;
    next();
  } catch (err) {
    return res.status(401).send({ message: "unauthorized access" });
  }
};

async function run() {
  try {
    await client.connect();
    const db = client.db("zap_shift-db");
    const userCollection = db.collection("users");
    const parcelsCollection = db.collection("parcels");
    const paymentCollection = db.collection("payments");
    const ridersCollection = db.collection("riders");
    const trackingsCollection = db.collection("trackings");

    // Verify Admin
    const verifyAdmin = async (req, res, next) => {
      const email = req.decoded_email;
      const user = await userCollection.findOne({ email });
      if (!user || user.role !== "admin") {
        return res.status(403).send({ message: "forbidden access" });
      }
      next();
    };

    // tracking related apis
    app.logTracking = async (trackingId, status) => {
      const log = {
        trackingId,
        status,
        details: status.split("-").join(" "),
        createAt: new Date(),
      };
      const result = await trackingsCollection.insertOne(log);
      return result;
    };

    // --- Routes ---

    // Test
    app.get("/", (req, res) => res.send("zap is shifting!"));

    // Users
    app.get("/users", async (req, res) => {
      const searchText = req.query.searchText;
      const query = {};
      if (searchText) {
        query.$or = [
          { displayName: { $regex: searchText, $options: "i" } },
          { email: { $regex: searchText, $options: "i" } },
        ];
      }
      const result = await userCollection
        .find(query)
        .sort({ createAt: 1 })
        .limit(2)
        .toArray();
      res.send(result);
    });

    app.get("/users/:email/role", async (req, res) => {
      const user = await userCollection.findOne({ email: req.params.email });
      res.send({ role: user?.role || "user" });
    });

    app.post("/users", async (req, res) => {
      const user = req.body;
      user.role = "user";
      user.createAt = new Date();
      const exists = await userCollection.findOne({ email: user.email });
      if (exists) return res.send({ message: "user exists" });
      const result = await userCollection.insertOne(user);
      res.send(result);
    });

    app.patch(
      "/users/:id/role",
      verifyFBToken,
      verifyAdmin,
      async (req, res) => {
        const id = req.params.id;
        const role = req.body.role;
        const result = await userCollection.updateOne(
          { _id: new ObjectId(id) },
          { $set: { role } }
        );
        res.send(result);
      }
    );

    // Parcels
    app.get("/parcels", async (req, res) => {
      const { email, deliveryStatus } = req.query;
      const query = {};
      if (email) query.senderEmail = email;
      if (deliveryStatus) query.deliveryStatus = deliveryStatus;
      const result = await parcelsCollection
        .find(query, { sort: { createAt: -1 } })
        .toArray();
      res.send(result);
    });

    app.get("/parcels/rider", async (req, res) => {
      const { riderEmail, deliveryStatus } = req.query;
      const query = {};
      if (riderEmail) {
        query.riderEmail = riderEmail;
      }
      if (deliveryStatus !== "parcel-delivered") {
        // query.deliveryStatus = {$in:['driver-assigned','rider-arriving']}
        query.deliveryStatus = { $nin: ["parcel-delivered"] };
      } else {
        query.deliveryStatus = deliveryStatus;
      }
      const result = await parcelsCollection.find(query).toArray();
      res.send(result);
    });

    app.get("/parcels/:id", async (req, res) => {
      const result = await parcelsCollection.findOne({
        _id: new ObjectId(req.params.id),
      });
      res.send(result);
    });

    // app.post("/parcels", async (req, res) => {
    //   const parcel = req.body;
    //   parcel.trackingId = generateTrackingId();
    //   parcel.createAt = new Date();
    //   parcel.trackingId = trackingId;

    //   await app.logTracking(trackingId,'parcel-created')
    //   const result = await parcelsCollection.insertOne(parcel);
    //   res.send(result);
    // });

    // Assign Rider

    app.post("/parcels", async (req, res) => {
      try {
        const parcel = req.body;
        const trackingId = generateTrackingId(); // generate once
        parcel.trackingId = trackingId;
        parcel.createAt = new Date();

        // log tracking
        await app.logTracking(trackingId, "parcel-created");

        const result = await parcelsCollection.insertOne(parcel);
        res.send(result);
      } catch (err) {
        console.error(err);
        res.status(500).send({ error: err.message });
      }
    });

    app.patch("/parcels/:id", async (req, res) => {
      const { riderId, riderName, riderEmail, trackingId } = req.body;
      const id = req.params.id;
      const updateParcel = {
        $set: {
          deliveryStatus: "driver-assigned",
          riderId,
          riderEmail,
        },
      };
      const parcelResult = await parcelsCollection.updateOne(
        { _id: new ObjectId(id) },
        updateParcel
      );

      const riderUpdate = { $set: { workStatus: "in_delivery" } };
      const riderResult = await ridersCollection.updateOne(
        { _id: new ObjectId(riderId) },
        riderUpdate
      );

      // log tracking
      await app.logTracking(trackingId, "driver-assigned");

      res.send({ parcelUpdated: parcelResult, riderUpdated: riderResult });
    });

    app.patch("/parcels/:id/status", async (req, res) => {
      const { deliveryStatus, riderId, trackingId } = req.body;
      const query = { _id: new ObjectId(req.params.id) };
      const updateDoc = {
        $set: {
          deliveryStatus: deliveryStatus,
        },
      };

      if (deliveryStatus === "parcel-delivered") {
        // update rider information
        const riderQuery = { _id: new ObjectId(riderId) };
        const riderUpdateDoc = {
          $set: {
            workStatus: "available",
          },
        };
        const riderResult = await ridersCollection.updateOne(
          riderQuery,
          riderUpdateDoc
        );
      }

      const result = await parcelsCollection.updateOne(query, updateDoc);
      // log tracking
      await app.logTracking(trackingId, deliveryStatus);
      res.send(result);
    });

    app.delete("/parcels/:id", async (req, res) => {
      const result = await parcelsCollection.deleteOne({
        _id: new ObjectId(req.params.id),
      });
      res.send(result);
    });

    // Riders
    app.get("/riders", async (req, res) => {
      const { status, riderDistrict, workStatus } = req.query;
      const query = {};
      if (status) query.status = status;
      if (riderDistrict) query.riderDistrict = riderDistrict;
      if (workStatus) query.workStatus = workStatus;
      const result = await ridersCollection.find(query).toArray();
      res.send(result);
    });

    app.post("/riders", async (req, res) => {
      const rider = req.body;
      rider.status = "pending";
      rider.createAt = new Date();
      const result = await ridersCollection.insertOne(rider);
      res.send(result);
    });

    app.patch("/riders/:id", verifyFBToken, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      const status = req.body.status;
      const update = { $set: { status, workStatus: "available" } };
      const result = await ridersCollection.updateOne(
        { _id: new ObjectId(id) },
        update
      );

      if (status === "approved") {
        await userCollection.updateOne(
          { email: req.body.email },
          { $set: { role: "rider" } }
        );
      }
      res.send(result);
    });

    // Payments
    app.post("/create-checkout-session", async (req, res) => {
      const paymentInfo = req.body;
      const amount = parseInt(paymentInfo.cost) * 100;

      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            price_data: {
              currency: "usd",
              unit_amount: amount,
              product_data: {
                name: `Please pay for: ${paymentInfo.parcelName}`,
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        metadata: {
          parcelId: paymentInfo.parcelId,
          senderEmail: paymentInfo.senderEmail,
          parcelName: paymentInfo.parcelName,
          trackingId: paymentInfo.trackingId,
        },
        customer_email: paymentInfo.senderEmail,
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
      });

      res.send({ url: session.url });
    });

    // app.patch("/payment-success", async (req, res) => {
    //   const session = await stripe.checkout.sessions.retrieve(
    //     req.query.session_id
    //   );
    //   const transactionId = session.payment_intent;

    //   const paymentExist = await paymentCollection.findOne({ transactionId });
    //   if (paymentExist) {
    //     return res.send({
    //       message: "already exists",
    //       transactionId,
    //       trackingId: paymentExist.trackingId,
    //     });
    //   }

    //   const parcelId = session.metadata.parcelId;
    //   await parcelsCollection.updateOne(
    //     { _id: new ObjectId(parcelId) },
    //     { $set: { paymentStatus: "paid", deliveryStatus: "pending-pickup" } }
    //   );

    //   const payment = {
    //     amount: session.amount_total / 100,
    //     currency: session.currency,
    //     customerEmail: session.customer_email,
    //     parcelId,
    //     parcelName: session.metadata.parcelName,
    //     transactionId,
    //     paymentStatus: session.payment_status,
    //     paidAt: new Date(),
    //     trackingId: session.metadata.trackingId,
    //   };

    //   await paymentCollection.insertOne(payment);
    //   res.send({ success: true, trackingId: session.metadata.trackingId });
    // });

    app.patch("/payment-success", async (req, res) => {
      const session = await stripe.checkout.sessions.retrieve(
        req.query.session_id
      );
      const transactionId = session.payment_intent;

      const paymentExist = await paymentCollection.findOne({ transactionId });
      if (paymentExist) {
        return res.send({
          message: "already exists",
          transactionId,
          trackingId: paymentExist.trackingId,
        });
      }

      const parcelId = session.metadata.parcelId;
      const trackingId = session.metadata.trackingId;

      // Update parcel status after payment
      await parcelsCollection.updateOne(
        { _id: new ObjectId(parcelId) },
        {
          $set: {
            paymentStatus: "paid",
            deliveryStatus: "pending-pickup",
          },
        }
      );

      // Log tracking here
      await app.logTracking(trackingId, "pending-pickup");

      // Insert payment info
      const payment = {
        amount: session.amount_total / 100,
        currency: session.currency,
        customerEmail: session.customer_email,
        parcelId,
        parcelName: session.metadata.parcelName,
        transactionId,
        paymentStatus: session.payment_status,
        paidAt: new Date(),
        trackingId,
      };

      await paymentCollection.insertOne(payment);

      res.send({ success: true, trackingId });
    });

    app.get("/payments", verifyFBToken, async (req, res) => {
      const email = req.query.email;
      if (email && email !== req.decoded_email)
        return res.status(403).send({ message: "forbidden access" });
      const payments = await paymentCollection
        .find({ customerEmail: email || undefined })
        .sort({ paidAt: -1 })
        .toArray();
      res.send(payments);
    });

    // tracking realted apis
    app.get("/trackings/:trackingId/logs", async (req, res) => {
      const trackingId = req.params.trackingId;
      const query = { trackingId };
      const result = await trackingsCollection.find(query).toArray();
      res.send(result);
    });

    // Ping
    await client.db("admin").command({ ping: 1 });
    console.log(
      "Pinged your deployment. You successfully connected to MongoDB!"
    );
  } finally {
    // await client.close();
  }
}

run().catch(console.dir);

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Server running on port ${port}`));
